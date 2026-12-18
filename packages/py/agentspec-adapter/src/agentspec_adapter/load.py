"""Load an agent file: validate it, then resolve every reference, held to the lock, into a ResolvedAgent."""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

from agentspec import (
    Content,
    Diagnostic,
    FileContent,
    HandlerCatalog,
    Lock,
    Reference,
    ReferenceParseError,
    RegistryResolver,
    Resolved,
    ResolveError,
    check_param_templates,
    parse_lock,
    parse_reference,
    parse_yaml,
    resolve_pinned,
    validate_agent,
)
from agentspec.content import content_file

from .errors import AgentLoadError
from .media import resolve_io
from .output_load import resolve_output
from .specs import conditional, handler_entry, model_preferences, remote_spec, server_spec, skill_front_matter
from .types import (
    AgentToolSpec,
    ExtensionSpec,
    FunctionToolSpec,
    HandlerEntry,
    McpServerSpec,
    RemoteAgentToolSpec,
    ResolvedAgent,
    SkillSpec,
    ToolSpec,
)
from .workspace import workspace_spec

CORE_EVENTS = [
    "on_session_start",
    "before_turn",
    "after_turn",
    "before_tool_call",
    "after_tool_call",
    "before_response",
    "on_session_end",
]

#: Use the lock file next to the agent file when it exists.
AUTO = "auto"


def lock_path_for(agent_path: str | os.PathLike[str]) -> Path:
    """The lock file for an agent file: same directory and base name, extension `.lock`."""
    path = Path(agent_path).resolve()
    return path.with_suffix(".lock")


def load_agent(
    path: str | os.PathLike[str],
    *,
    registry: RegistryResolver | None = None,
    handlers: HandlerCatalog | None = None,
    lock: Lock | bool | str = AUTO,
) -> ResolvedAgent:
    """Load an agent file. Raises AgentLoadError with every problem when it cannot be loaded.

    `lock`: a Lock to hold references to; `"auto"` (default) uses the sibling `.lock` file if present; False ignores it.
    """
    return _load(Path(path).resolve(), registry, handlers, lock, [])


def load_agent_document(
    doc: Any,
    *,
    base_dir: str | os.PathLike[str] | None = None,
    registry: RegistryResolver | None = None,
    handlers: HandlerCatalog | None = None,
    lock: Lock | None = None,
) -> ResolvedAgent:
    """Load an agent from an already parsed document. `file:` references resolve from `base_dir`."""
    return _resolve_document(doc, registry, handlers, lock, None, str(base_dir) if base_dir is not None else None, [])


def _load(
    path: Path,
    registry: RegistryResolver | None,
    handlers: HandlerCatalog | None,
    lock: Lock | bool | str,
    stack: list[str],
) -> ResolvedAgent:
    file = str(path)
    if file in stack:
        raise AgentLoadError(
            file, [Diagnostic("invalid-reference", "", f"sub-agent cycle: {' → '.join([*stack, file])}")]
        )
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as error:
        raise AgentLoadError(file, [Diagnostic("file-not-found", "", str(error))]) from error
    parsed = parse_yaml(text)
    if parsed.diagnostics:
        raise AgentLoadError(file, parsed.diagnostics)

    used: Lock | None = None
    if isinstance(lock, Lock):
        used = lock
    elif lock is not False:
        lock_file = lock_path_for(path)
        if lock_file.exists():
            try:
                used = parse_lock(lock_file.read_text(encoding="utf-8"))
            except ValueError as error:
                raise AgentLoadError(file, [Diagnostic("integrity-mismatch", "", f"{lock_file}: {error}")]) from error
    try:
        return _resolve_document(parsed.value, registry, handlers, used, file, str(path.parent), [*stack, file])
    except AgentLoadError as error:
        if error.file != file:
            raise
        located = []
        for d in error.diagnostics:
            pos = parsed.locate(d.pointer)
            located.append(Diagnostic(d.code, d.pointer, d.message, pos[0], pos[1]) if pos else d)
        raise AgentLoadError(file, located) from None


@dataclass
class _State:
    registry: RegistryResolver | None
    handlers: HandlerCatalog | None
    lock: Lock | None
    base_dir: str | None
    file: str | None
    stack: list[str]
    diagnostics: list[Diagnostic] = field(default_factory=list)


def _resolve_document(
    doc: Any,
    registry: RegistryResolver | None,
    handlers: HandlerCatalog | None,
    lock: Lock | None,
    file: str | None,
    base_dir: str | None,
    stack: list[str],
) -> ResolvedAgent:
    validation = validate_agent(
        doc, base_dir=base_dir, registry=registry, handlers=handlers, lock=lock, ignore_evals=True
    )
    if not validation.valid:
        raise AgentLoadError(file, validation.diagnostics)
    state = _State(registry, handlers, lock, base_dir, file, stack)

    declared = list(doc["params"]) if isinstance(doc.get("params"), dict) else []
    prompt = (
        doc["prompt"]
        if isinstance(doc.get("prompt"), str)
        else _resolve_prompt(state, str(doc.get("prompt_ref")), declared)
    )
    extensions = [
        ExtensionSpec(
            ref=info.ref,
            id=info.id,
            version=info.version,
            events=list(info.events),
            blocks={key: doc[key] for key in info.blocks if key in doc},
        )
        for info in validation.extensions
    ]
    tools = _resolve_tools(state, doc.get("tools"))
    mcp = _resolve_mcp(state, doc.get("mcp"))
    skills = _resolve_skills(state, doc.get("skills"))
    guards = _resolve_handlers(state, doc.get("guards"), "guards")
    hooks = _resolve_handlers(state, doc.get("hooks"), "hooks")
    output = resolve_output(doc, extensions, lambda raw, ptr, kind: _fetch(state, raw, ptr, kind=kind), state.diagnostics)
    if state.diagnostics:
        raise AgentLoadError(file, state.diagnostics)

    model = doc.get("model")
    return ResolvedAgent(
        name=str(doc["name"]),
        prompt=prompt or "",
        prompt_ref=doc["prompt_ref"] if isinstance(doc.get("prompt_ref"), str) else None,
        params=dict(doc.get("params") or {}),
        tools=tools,
        mcp=mcp,
        skills=skills,
        hooks=hooks,
        guards=guards,
        extensions=extensions,
        events=[*CORE_EVENTS, *(event for ext in extensions for event in ext.events)],
        path=file,
        version=doc.get("version") if isinstance(doc.get("version"), str) else None,
        description=doc.get("description") if isinstance(doc.get("description"), str) else None,
        model=model_preferences(model) if isinstance(model, dict) else None,
        output=output,
        lock=lock,
        metadata=dict(doc["metadata"]) if isinstance(doc.get("metadata"), dict) else None,
        workspace=workspace_spec(doc["workspace"]) if isinstance(doc.get("workspace"), dict) else None,
        secrets_declared=validation.declarations.declared if validation.declarations else False,
        secrets=validation.declarations.secrets if validation.declarations else {},
        environment=validation.declarations.environment if validation.declarations else {},
        io=resolve_io(doc.get("io")),
    )


def _fetch(state: _State, raw: str, pointer: str, **kind: Any) -> tuple[Reference, Resolved] | None:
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


def _part_document(
    state: _State, content: Content, file_name: str, spec: str, raw: str, pointer: str
) -> dict[str, Any] | None:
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


def _check_fragment(state: _State, fragment: dict[str, Any], raw: str, pointer: str) -> bool:
    """Check a fragment of a part against the agent/v1 rules by validating it inside a minimal agent document."""
    result = validate_agent({"spec": "agent/v1", "name": "part", "prompt": "part", **fragment}, handlers=state.handlers)
    for d in result.diagnostics:
        state.diagnostics.append(Diagnostic(d.code, pointer, f"{raw}{d.pointer}: {d.message}"))
    return result.valid


def _resolve_prompt(state: _State, raw: str, params: list[str]) -> str | None:
    part = _fetch(state, raw, "/prompt_ref", kind="prompts")
    if part is None:
        return None
    data = content_file(part[1].content, "prompt.md")
    if data is None:
        state.diagnostics.append(Diagnostic("reference-unresolved", "/prompt_ref", f"{raw} has no prompt.md"))
        return None
    text = data.decode("utf-8")
    check_param_templates(
        text,
        params,
        "/prompt_ref",
        lambda code, ptr, message: state.diagnostics.append(Diagnostic(code, ptr, f"{raw}: {message}")),
    )
    return text


def _function_tool(name: str, entry: dict[str, Any], source: str, declared: dict[str, Any], key: str) -> FunctionToolSpec:
    """A function tool; its `when:` comes from the entry that declared it (a tool set's `use` entry for its tools)."""
    parameters = entry.get("parameters")
    return FunctionToolSpec(
        name=name,
        description=str(entry.get("description")),
        parameters=parameters if isinstance(parameters, dict) else {"type": "object", "properties": {}},
        source=source,
        when=conditional(declared).get("when"),
        part=f"tools.{key}",
    )


def _resolve_tools(state: _State, tools: Any) -> list[ToolSpec]:
    if not isinstance(tools, dict):
        return []
    out: list[ToolSpec] = []
    origin: dict[str, str] = {}

    def add(tool: ToolSpec, pointer: str) -> None:
        if tool.name in origin:
            state.diagnostics.append(
                Diagnostic(
                    "schema", pointer, f'tool "{tool.name}" is defined twice ({origin[tool.name]} and {tool.source})'
                )
            )
            return
        origin[tool.name] = tool.source
        out.append(tool)

    for name, entry in tools.items():
        if not isinstance(entry, dict):
            continue
        pointer = f"/tools/{name}"
        if isinstance(entry.get("use"), str):
            raw = entry["use"]
            part = _fetch(state, raw, f"{pointer}/use", kind="toolsets")
            if part is None:
                continue
            tool_set = _part_document(state, part[1].content, "toolset.yaml", "toolset/v1", raw, f"{pointer}/use")
            if tool_set is None or not _check_fragment(state, {"tools": tool_set.get("tools")}, raw, f"{pointer}/use"):
                continue
            for set_name, set_tool in (tool_set.get("tools") or {}).items():
                if not isinstance(set_tool, dict) or set_tool.get("type") != "function":
                    state.diagnostics.append(
                        Diagnostic(
                            "schema",
                            f"{pointer}/use",
                            f'{raw}: tool "{set_name}" must be a function tool (tool sets do not nest, and agent tools in tool sets are not supported here)',
                        )
                    )
                    continue
                add(_function_tool(set_name, set_tool, raw, entry, name), f"{pointer}/use")
        elif entry.get("type") == "function":
            add(_function_tool(name, entry, pointer, entry, name), pointer)
        elif entry.get("type") == "agent" and isinstance(entry.get("remote"), dict):
            add(
                RemoteAgentToolSpec(
                    name=name,
                    description=str(entry.get("description")),
                    remote=remote_spec(entry["remote"]),
                    source=pointer,
                    when=conditional(entry).get("when"),
                ),
                pointer,
            )
        elif entry.get("type") == "agent" and isinstance(entry.get("ref"), str):
            part = _fetch(state, entry["ref"], f"{pointer}/ref", file_only=True)
            if part is None or part[0].scheme != "file" or state.base_dir is None:
                continue
            sub_path = Path(state.base_dir, part[0].path).resolve()
            try:
                agent = _load(sub_path, state.registry, state.handlers, AUTO, state.stack)
            except AgentLoadError as error:
                state.diagnostics.append(Diagnostic("reference-unresolved", f"{pointer}/ref", str(error)))
                continue
            add(
                AgentToolSpec(
                    name=name,
                    description=str(entry.get("description")),
                    agent=agent,
                    source=pointer,
                    when=conditional(entry).get("when"),
                ),
                pointer,
            )
    return out


def _resolve_mcp(state: _State, mcp: Any) -> list[McpServerSpec]:
    if not isinstance(mcp, dict):
        return []
    out: list[McpServerSpec] = []
    for name, entry in mcp.items():
        if not isinstance(entry, dict):
            continue
        if isinstance(entry.get("ref"), str):
            raw = entry["ref"]
            pointer = f"/mcp/{name}/ref"
            part = _fetch(state, raw, pointer, kind="mcp")
            if part is None:
                continue
            doc = _part_document(state, part[1].content, "server.yaml", "mcp/v1", raw, pointer)
            if doc is None:
                continue
            server = doc.get("server")
            if not isinstance(server, dict) or "ref" in server or "tools" in server:
                state.diagnostics.append(
                    Diagnostic(
                        "schema", pointer, f"{raw}: server must be a remote or local server entry without ref or tools"
                    )
                )
                continue
            if not _check_fragment(state, {"mcp": {name: server}}, raw, pointer):
                continue
            spec = server_spec(name, server)
            spec.ref = raw
        else:
            spec = server_spec(name, entry)
        if isinstance(entry.get("tools"), list):
            spec.tools = [str(t) for t in entry["tools"]]
        spec.when = conditional(entry).get("when")
        out.append(spec)
    return out


def _resolve_skills(state: _State, skills: Any) -> list[SkillSpec]:
    if not isinstance(skills, list):
        return []
    out: list[SkillSpec] = []
    for i, item in enumerate(skills):
        # A skill is a reference, or {ref, when}.
        raw = item.get("ref") if isinstance(item, dict) else item
        if not isinstance(raw, str):
            continue
        part = _fetch(state, raw, f"/skills/{i}/ref" if isinstance(item, dict) else f"/skills/{i}", kind="skills")
        if part is None:
            continue
        ref, resolved = part
        content = resolved.content
        files = {"SKILL.md": content.data} if isinstance(content, FileContent) else dict(content.files)
        front = skill_front_matter(files["SKILL.md"].decode("utf-8")) if "SKILL.md" in files else {}
        fallback = (
            ref.name if ref.scheme == "registry" else re.sub(r"\.md$", "", Path(ref.path).name, flags=re.IGNORECASE)
        )
        out.append(
            SkillSpec(
                name=front.get("name", fallback),
                ref=raw,
                integrity=resolved.integrity,
                files=files,
                description=front.get("description"),
                when=conditional(item).get("when") if isinstance(item, dict) else None,
            )
        )
    return out


def _resolve_handlers(state: _State, section: Any, kind: str) -> dict[str, list[HandlerEntry]]:
    if not isinstance(section, dict):
        return {}
    out: dict[str, list[HandlerEntry]] = {}
    for event, entries in section.items():
        if not isinstance(entries, list):
            continue
        items: list[HandlerEntry] = []
        for i, entry in enumerate(entries):
            if not isinstance(entry, dict):
                continue
            pointer = f"/{kind}/{event}/{i}"
            if not isinstance(entry.get("use"), str):
                items.append(handler_entry(entry, pointer))
                continue
            raw = entry["use"]
            part = _fetch(state, raw, f"{pointer}/use", kind="guardsets")
            if part is None:
                continue
            guard_set = _part_document(state, part[1].content, "guardset.yaml", "guardset/v1", raw, f"{pointer}/use")
            if guard_set is None:
                continue
            set_entries = (
                (guard_set.get("guards") or {}).get(event) if isinstance(guard_set.get("guards"), dict) else None
            )
            if not isinstance(set_entries, list) or not set_entries:
                state.diagnostics.append(Diagnostic("schema", f"{pointer}/use", f"{raw} has no guards for {event}"))
                continue
            if any(isinstance(e, dict) and "use" in e for e in set_entries):
                state.diagnostics.append(
                    Diagnostic("schema", f"{pointer}/use", f"{raw}: guard sets cannot use other guard sets")
                )
                continue
            # Checked under a core event so extension events validate too; only entry shape and handlers matter here.
            if not _check_fragment(state, {"guards": {"before_turn": set_entries}}, raw, f"{pointer}/use"):
                continue
            # The use entry's when: and optional: apply to each guard the set adds.
            items.extend(replace(handler_entry(e, raw), **conditional(entry)) for e in set_entries)
        out[event] = items
    return out
