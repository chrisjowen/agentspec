"""Load a crew file: validate it, read its pattern, and load every local member's agent file, all held to the crew's lock."""

from __future__ import annotations

import os
import tempfile
from pathlib import Path
from typing import Any

from crewcompose import (
    CREW_EVENTS,
    Diagnostic,
    FileContent,
    HandlerCatalog,
    Lock,
    OutcomeKind,
    ReferenceParseError,
    RegistryResolver,
    ResolveError,
    limit_caps,
    parse_lock,
    parse_reference,
    parse_yaml,
    resolve_pinned,
    validate_crew,
)

from ..errors import AgentLoadError
from ..load import AUTO, load_agent, lock_path_for
from ..load_sources import session_policy
from ..specs import handler_entry, parse_duration, remote_spec
from ..types import HandlerEntry, ResolvedAgent
from ..workspace import workspace_spec
from .types import LimitsSpec, LocalMemberSpec, MemberOverrides, MemberSpec, OutcomeSpec, RemoteMemberSpec, ResolvedCrew


def load_crew(
    path: str | os.PathLike[str],
    *,
    registry: RegistryResolver | None = None,
    handlers: HandlerCatalog | None = None,
    lock: Lock | bool | str = AUTO,
) -> ResolvedCrew:
    """Load a crew file: validate it (schema, pattern, members, handlers, secrets), resolve its
    pattern and load every local member's agent file, all held to the crew's lock.

    `registry` resolves the pattern, `agent://` members and their parts. `handlers` are the
    handlers the host registers: unknown names fail the load, in the crew and in every member.
    `lock`: a Lock; `"auto"` (default) uses `crew.lock` next to the crew file; False ignores it.
    Raises AgentLoadError with every problem when the crew cannot be loaded.
    """
    file_path = Path(path).resolve()
    file = str(file_path)
    try:
        text = file_path.read_text(encoding="utf-8")
    except OSError as error:
        raise AgentLoadError(file, [Diagnostic("file-not-found", "", str(error))]) from error
    parsed = parse_yaml(text)
    if parsed.diagnostics:
        raise AgentLoadError(file, parsed.diagnostics)

    def locate(diagnostics: list[Diagnostic]) -> list[Diagnostic]:
        out = []
        for d in diagnostics:
            pos = parsed.locate(d.pointer)
            out.append(Diagnostic(d.code, d.pointer, d.message, pos[0], pos[1]) if pos else d)
        return out

    used: Lock | None = None
    if isinstance(lock, Lock):
        used = lock
    elif lock is not False:
        lock_file = lock_path_for(file_path)
        if lock_file.exists():
            try:
                used = parse_lock(lock_file.read_text(encoding="utf-8"))
            except ValueError as error:
                raise AgentLoadError(file, [Diagnostic("integrity-mismatch", "", f"{lock_file}: {error}")]) from error

    doc = parsed.value
    if not isinstance(doc, dict) or doc.get("spec") != "crew/v1":
        raise AgentLoadError(file, [Diagnostic("schema", "/spec", "not a crew/v1 file")])
    base_dir = str(file_path.parent)
    validation = validate_crew(
        doc, base_dir=base_dir, registry=registry, handlers=handlers, lock=used, ignore_evals=True
    )
    if not validation.valid or validation.pattern is None:
        raise AgentLoadError(file, locate(validation.diagnostics))
    pattern = validation.pattern

    diagnostics: list[Diagnostic] = []
    members: list[MemberSpec] = []
    for name, entry in doc["members"].items():
        overrides = entry.get("overrides") if isinstance(entry.get("overrides"), dict) else {}
        member_overrides = MemberOverrides(
            visibility=overrides.get("visibility") or "transcript",
            prompt_append=overrides["prompt_append"] if isinstance(overrides.get("prompt_append"), str) else None,
            workspace=workspace_spec(overrides["workspace"]) if isinstance(overrides.get("workspace"), dict) else None,
            limits=limit_caps(overrides["limits"]) if isinstance(overrides.get("limits"), dict) else None,
        )
        role = entry["role"] if isinstance(entry.get("role"), str) else None
        description = entry["description"] if isinstance(entry.get("description"), str) else None
        if isinstance(entry.get("remote"), dict):
            members.append(
                RemoteMemberSpec(
                    name=name,
                    description=description or name,
                    overrides=member_overrides,
                    remote=remote_spec(entry["remote"]),
                    role=role,
                )
            )
            continue
        ref = str(entry.get("agent"))
        pointer = f"/members/{name}/agent"
        try:
            agent = _load_member_agent(ref, base_dir, used, registry, handlers)
        except AgentLoadError as error:
            diagnostics.append(Diagnostic("reference-unresolved", pointer, str(error)))
            continue
        except ResolveError as error:
            code = "integrity-mismatch" if error.code == "integrity-mismatch" else "reference-unresolved"
            diagnostics.append(Diagnostic(code, pointer, str(error)))
            continue
        members.append(
            LocalMemberSpec(
                name=name,
                description=description or agent.description or name,
                overrides=member_overrides,
                ref=ref,
                agent=agent,
                params=dict(entry["params"]) if isinstance(entry.get("params"), dict) else {},
                role=role,
            )
        )
    if diagnostics:
        raise AgentLoadError(file, locate(diagnostics))

    return ResolvedCrew(
        name=str(doc["name"]),
        pattern=pattern,
        block=doc.get(pattern.block),
        members=members,
        outcome=_outcome_spec(doc.get("outcome"), pattern.outcomes[0] if pattern.outcomes else "last"),
        limits=_limits_spec(doc.get("limits")),
        hooks=_handler_section(doc.get("hooks"), "hooks"),
        guards=_handler_section(doc.get("guards"), "guards"),
        events=[
            *CREW_EVENTS,
            *dict.fromkeys(e for p in [pattern, *(validation.nested or {}).values()] for e in p.events),
        ],
        path=file,
        nested=validation.nested,
        version=doc["version"] if isinstance(doc.get("version"), str) else None,
        description=doc["description"] if isinstance(doc.get("description"), str) else None,
        lock=used,
        session=session_policy(doc["session"]) if isinstance(doc.get("session"), dict) else None,
        secrets_declared=validation.declarations.declared if validation.declarations else False,
        secrets=validation.declarations.secrets if validation.declarations else {},
        environment=validation.declarations.environment if validation.declarations else {},
    )


def _load_member_agent(
    ref: str, base_dir: str, lock: Lock | None, registry: RegistryResolver | None, handlers: HandlerCatalog | None
) -> ResolvedAgent:
    """A member's agent file: `file:` from the crew's directory, `agent://` from the registry at its locked version."""
    try:
        parsed = parse_reference(ref, kind="agent")
    except ReferenceParseError as error:
        raise ResolveError("not-found", str(error)) from error
    if parsed.scheme == "file":
        return load_agent(Path(base_dir, parsed.path), registry=registry, handlers=handlers)
    # A registry agent is a directory part with config.yaml (and its own config.lock, if it has one).
    resolved = resolve_pinned(parsed, registry=registry, lock=lock)
    content = resolved.content
    files = {"config.yaml": content.data} if isinstance(content, FileContent) else dict(content.files)
    if "config.yaml" not in files:
        raise ResolveError("not-found", f"{ref} has no config.yaml")
    directory = Path(tempfile.mkdtemp(prefix="crewcompose-agent-"))
    for relative, data in files.items():
        target = directory / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    return load_agent(directory / "config.yaml", registry=registry, handlers=handlers)


def _outcome_spec(outcome: Any, fallback: OutcomeKind) -> OutcomeSpec:
    by = outcome["by"] if isinstance(outcome, dict) and isinstance(outcome.get("by"), str) else fallback
    spec = OutcomeSpec(by="judge", judge=by[len("judge:") :]) if by.startswith("judge:") else OutcomeSpec(by=by)
    if isinstance(outcome, dict) and isinstance(outcome.get("report_by"), str):
        spec.report_by = outcome["report_by"]
    return spec


def _number(value: Any) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool)


def _limits_spec(limits: Any) -> LimitsSpec:
    spec = LimitsSpec()
    if not isinstance(limits, dict):
        return spec
    if _number(limits.get("max_rounds")):
        spec.max_rounds = limits["max_rounds"]
    if _number(limits.get("max_messages")):
        spec.max_messages = limits["max_messages"]
    if isinstance(limits.get("timeout"), str):
        spec.timeout_ms = parse_duration(limits["timeout"])
    if _number(limits.get("budget_usd")):
        spec.budget_usd = limits["budget_usd"]
    return spec


def _handler_section(section: Any, kind: str) -> dict[str, list[HandlerEntry]]:
    if not isinstance(section, dict):
        return {}
    out: dict[str, list[HandlerEntry]] = {}
    for event, entries in section.items():
        if not isinstance(entries, list):
            continue
        out[event] = [
            handler_entry(entry, f"/{kind}/{event}/{i}") for i, entry in enumerate(entries) if isinstance(entry, dict)
        ]
    return out
