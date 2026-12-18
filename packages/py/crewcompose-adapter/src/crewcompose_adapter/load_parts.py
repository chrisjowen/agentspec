"""Resolving the parts an agent file references, held to its lock, with problems collected as diagnostics."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from crewcompose import (
    Content,
    Diagnostic,
    HandlerCatalog,
    Lock,
    Reference,
    ReferenceParseError,
    RegistryResolver,
    Resolved,
    ResolveError,
    parse_reference,
    parse_yaml,
    resolve_pinned,
    validate_agent,
)
from crewcompose.content import content_file


@dataclass
class ResolveState:
    """What resolving one agent document carries: where references resolve from, and the problems found so far."""

    registry: RegistryResolver | None
    handlers: HandlerCatalog | None
    lock: Lock | None
    base_dir: str | None
    file: str | None
    stack: list[str]
    diagnostics: list[Diagnostic] = field(default_factory=list)


def fetch_part(state: ResolveState, raw: str, pointer: str, **kind: Any) -> tuple[Reference, Resolved] | None:
    """Resolve a reference held to the lock, reporting failures as diagnostics."""
    try:
        ref = parse_reference(raw, **kind)
    except ReferenceParseError as error:
        state.diagnostics.append(Diagnostic(error.code, pointer, str(error)))
        return None
    try:
        resolved = resolve_pinned(
            ref, base_dir=state.base_dir, registry=state.registry, lock=state.lock, pin_files=True
        )
    except ResolveError as error:
        code = error.code if error.code in ("integrity-mismatch", "file-escape") else "reference-unresolved"
        state.diagnostics.append(Diagnostic(code, pointer, str(error)))
        return None
    return ref, resolved


def part_document(
    state: ResolveState, content: Content, file_name: str, spec: str, raw: str, pointer: str
) -> dict[str, Any] | None:
    """Read and parse a YAML part document (`toolset.yaml`, `guardset.yaml`, `server.yaml`, `knowledge.yaml`), checking its `spec`."""
    data = content_file(content, file_name)
    if data is None:
        state.diagnostics.append(Diagnostic("reference-unresolved", pointer, f"{raw} has no {file_name}"))
        return None
    parsed = parse_yaml(data.decode("utf-8"))
    if parsed.diagnostics or not isinstance(parsed.value, dict):
        message = parsed.diagnostics[0].message if parsed.diagnostics else "not a mapping"
        state.diagnostics.append(Diagnostic("yaml", pointer, f"{raw}: {message}"))
        return None
    if parsed.value.get("spec") != spec:
        state.diagnostics.append(Diagnostic("schema", pointer, f"{raw}: expected spec: {spec}"))
        return None
    return parsed.value


def check_fragment(state: ResolveState, fragment: dict[str, Any], raw: str, pointer: str) -> bool:
    """Check a fragment of a part against the agent/v1 rules by validating it inside a minimal agent document."""
    result = validate_agent({"spec": "agent/v1", "name": "part", "prompt": "part", **fragment}, handlers=state.handlers)
    for d in result.diagnostics:
        state.diagnostics.append(Diagnostic(d.code, pointer, f"{raw}{d.pointer}: {d.message}"))
    return result.valid
