"""Load an agent file: validate it, then resolve every reference, held to the lock, into a ResolvedAgent."""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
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
    parse_lock,
    parse_reference,
    parse_yaml,
    resolve_pinned,
    validate_agent,
)
from agentspec.content import content_file

from .errors import AgentLoadError
from .types import (
    AgentToolSpec,
    ExtensionSpec,
    FunctionToolSpec,
    HandlerEntry,
    Match,
    McpServerSpec,
    ModelPreferences,
    RemoteAgentToolSpec,
    RemoteSpec,
    ResolvedAgent,
    SkillSpec,
    ToolSpec,
)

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


def _load(path: Path, registry: RegistryResolver | None, handlers: HandlerCatalog | None, lock: Lock | bool | str, stack: list[str]) -> ResolvedAgent:
    file = str(path)
    if file in stack:
        raise AgentLoadError(file, [Diagnostic("invalid-reference", "", f"sub-agent cycle: {' → '.join([*stack, file])}")])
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
    validation = validate_agent(doc, base_dir=base_dir, registry=registry, handlers=handlers, lock=lock)
    if not validation.valid:
        raise AgentLoadError(file, validation.diagnostics)
    state = _State(registry, handlers, lock, base_dir, file, stack)

    prompt = doc["prompt"] if isinstance(doc.get("prompt"), str) else _resolve_prompt(state, str(doc.get("prompt_ref")))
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
    if state.diagnostics:
        raise AgentLoadError(file, state.diagnostics)

    model = doc.get("model")
    return ResolvedAgent(
        name=str(doc["name"]),
        prompt=prompt or "",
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
        model=_model_preferences(model) if isinstance(model, dict) else None,
        lock=lock,
    )


def _model_preferences(model: dict[str, Any]) -> ModelPreferences:
    return ModelPreferences(
        prefer=[str(p) for p in model.get("prefer", [])],
        reasoning=model.get("reasoning"),
        min_context=parse_context(model["min_context"]) if "min_context" in model else None,
    )


def parse_context(value: int | str) -> int:
    """`200k` → 200000, `1m` → 1000000; integers pass through."""
    if isinstance(value, int):
        return value
    match = re.fullmatch(r"([1-9][0-9]*)([kKmM]?)", value)
    if not match:
        raise ValueError(f"invalid context size {value!r}")
    unit = match.group(2).lower()
    return int(match.group(1)) * (1_000 if unit == "k" else 1_000_000 if unit == "m" else 1)


def _fetch(state: _State, raw: str, pointer: str, **kind: Any) -> tuple[Reference, Resolved] | None:
    try:
        ref = parse_reference(raw, **kind)
    except ReferenceParseError as error:
        state.diagnostics.append(Diagnostic(error.code, pointer, str(error)))
        return None
    try:
        resolved = resolve_pinned(ref, base_dir=state.base_dir, registry=state.registry, lock=state.lock, pin_files=True)
    except ResolveError as error:
        code = error.code if error.code in ("integrity-mismatch", "file-escape") else "reference-unresolved"
        state.diagnostics.append(Diagnostic(code, pointer, str(error)))
        return None
    return ref, resolved


def _part_document(state: _State, content: Content, file_name: str, spec: str, raw: str, pointer: str) -> dict[str, Any] | None:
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


def _resolve_prompt(state: _State, raw: str) -> str | None:
    part = _fetch(state, raw, "/prompt_ref", kind="prompts")
    if part is None:
        return None
    data = content_file(part[1].content, "prompt.md")
    if data is None:
        state.diagnostics.append(Diagnostic("reference-unresolved", "/prompt_ref", f"{raw} has no prompt.md"))
        return None
    return data.decode("utf-8")


def _function_tool(name: str, entry: dict[str, Any], source: str) -> FunctionToolSpec:
    parameters = entry.get("parameters")
    return FunctionToolSpec(
        name=name,
        description=str(entry.get("description")),
        parameters=parameters if isinstance(parameters, dict) else {"type": "object", "properties": {}},
        source=source,
    )


def _resolve_tools(state: _State, tools: Any) -> list[ToolSpec]:
    if not isinstance(tools, dict):
        return []
    out: list[ToolSpec] = []
    origin: dict[str, str] = {}

    def add(tool: ToolSpec, pointer: str) -> None:
        if tool.name in origin:
            state.diagnostics.append(Diagnostic("schema", pointer, f'tool "{tool.name}" is defined twice ({origin[tool.name]} and {tool.source})'))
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
                add(_function_tool(set_name, set_tool, raw), f"{pointer}/use")
        elif entry.get("type") == "function":
            add(_function_tool(name, entry, pointer), pointer)
        elif entry.get("type") == "agent" and isinstance(entry.get("remote"), dict):
            add(RemoteAgentToolSpec(name=name, description=str(entry.get("description")), remote=remote_spec(entry["remote"]), source=pointer), pointer)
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
            add(AgentToolSpec(name=name, description=str(entry.get("description")), agent=agent, source=pointer), pointer)
    return out


def parse_duration(value: str) -> int:
    """`30s` → 30000 (milliseconds); `500ms`, `15m` and `2h` likewise."""
    match = re.fullmatch(r"([1-9][0-9]*)(ms|s|m|h)", value)
    if not match:
        raise ValueError(f"invalid duration {value!r}")
    return int(match.group(1)) * {"ms": 1, "s": 1_000, "m": 60_000, "h": 3_600_000}[match.group(2)]


def remote_spec(remote: dict[str, Any]) -> RemoteSpec:
    """A validated `remote:` block as a RemoteSpec."""
    auth = remote.get("auth")
    return RemoteSpec(
        protocol=remote.get("protocol"),  # type: ignore[arg-type]  # checked by the schema
        headers=_string_map(remote.get("headers")),
        card=remote["card"] if isinstance(remote.get("card"), str) else None,
        url=remote["url"] if isinstance(remote.get("url"), str) else None,
        tool=remote["tool"] if isinstance(remote.get("tool"), str) else None,
        bearer=auth["bearer"] if isinstance(auth, dict) and isinstance(auth.get("bearer"), str) else None,
        timeout_ms=parse_duration(remote["timeout"]) if isinstance(remote.get("timeout"), str) else None,
    )


def _string_map(value: Any) -> dict[str, str]:
    return {str(k): str(v) for k, v in value.items()} if isinstance(value, dict) else {}


def _server_spec(name: str, server: dict[str, Any]) -> McpServerSpec:
    if isinstance(server.get("url"), str):
        return McpServerSpec(name=name, transport="http", url=server["url"], headers=_string_map(server.get("headers")))
    return McpServerSpec(
        name=name,
        transport="stdio",
        command=str(server.get("command")),
        args=[str(a) for a in server.get("args") or []],
        env=_string_map(server.get("env")),
    )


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
                state.diagnostics.append(Diagnostic("schema", pointer, f"{raw}: server must be a remote or local server entry without ref or tools"))
                continue
            if not _check_fragment(state, {"mcp": {name: server}}, raw, pointer):
                continue
            spec = _server_spec(name, server)
            spec.ref = raw
        else:
            spec = _server_spec(name, entry)
        if isinstance(entry.get("tools"), list):
            spec.tools = [str(t) for t in entry["tools"]]
        out.append(spec)
    return out


def skill_front_matter(text: str) -> dict[str, str]:
    """Name and description from a SKILL.md front matter block, if it has one."""
    match = re.match(r"^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)", text)
    if not match:
        return {}
    parsed = parse_yaml(match.group(1))
    if parsed.diagnostics or not isinstance(parsed.value, dict):
        return {}
    return {key: parsed.value[key] for key in ("name", "description") if isinstance(parsed.value.get(key), str)}


def _resolve_skills(state: _State, skills: Any) -> list[SkillSpec]:
    if not isinstance(skills, list):
        return []
    out: list[SkillSpec] = []
    for i, raw in enumerate(skills):
        if not isinstance(raw, str):
            continue
        part = _fetch(state, raw, f"/skills/{i}", kind="skills")
        if part is None:
            continue
        ref, resolved = part
        content = resolved.content
        files = {"SKILL.md": content.data} if isinstance(content, FileContent) else dict(content.files)
        front = skill_front_matter(files["SKILL.md"].decode("utf-8")) if "SKILL.md" in files else {}
        fallback = ref.name if ref.scheme == "registry" else re.sub(r"\.md$", "", Path(ref.path).name, flags=re.IGNORECASE)
        out.append(
            SkillSpec(
                name=front.get("name", fallback),
                ref=raw,
                integrity=resolved.integrity,
                files=files,
                description=front.get("description"),
            )
        )
    return out


def _normalise_match(match: Any) -> Match | None:
    if not isinstance(match, dict):
        return None
    out = Match()
    for key, attr in (("tool", "tool"), ("mcp", "mcp"), ("skill", "skill"), ("from", "from_"), ("to", "to")):
        value = match.get(key)
        if isinstance(value, str):
            setattr(out, attr, [value])
        elif isinstance(value, list):
            setattr(out, attr, [str(v) for v in value])
    return out


def handler_entry(entry: dict[str, Any], source: str) -> HandlerEntry:
    """A hook or guard entry as written (not a guard set reference)."""
    config = entry.get("with")
    return HandlerEntry(
        handler=str(entry.get("handler")),
        with_=config if isinstance(config, dict) else {},
        source=source,
        match=_normalise_match(entry.get("match")),
    )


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
            set_entries = (guard_set.get("guards") or {}).get(event) if isinstance(guard_set.get("guards"), dict) else None
            if not isinstance(set_entries, list) or not set_entries:
                state.diagnostics.append(Diagnostic("schema", f"{pointer}/use", f"{raw} has no guards for {event}"))
                continue
            if any(isinstance(e, dict) and "use" in e for e in set_entries):
                state.diagnostics.append(Diagnostic("schema", f"{pointer}/use", f"{raw}: guard sets cannot use other guard sets"))
                continue
            # Checked under a core event so extension events validate too; only entry shape and handlers matter here.
            if not _check_fragment(state, {"guards": {"before_turn": set_entries}}, raw, f"{pointer}/use"):
                continue
            items.extend(handler_entry(e, raw) for e in set_entries)
        out[event] = items
    return out
