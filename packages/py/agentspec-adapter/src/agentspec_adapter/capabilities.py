"""What each harness carries natively, emulates, or cannot carry."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal, TypeAlias

from agentspec import CREW_CAPABILITIES

from .errors import UnsupportedFeatureError, UnsupportedIssue
from .media import MODALITIES
from .types import ResolvedAgent

if TYPE_CHECKING:
    from .crew.types import CrewCapabilities

Support: TypeAlias = Literal["native", "emulated", "unsupported"]


@dataclass(frozen=True, slots=True)
class Capability:
    support: Support
    #: How the part maps, in one sentence, for the README's capability matrix.
    note: str


#: Every part of agent/v1 an adapter declares support for, in README order.
CAPABILITY_PARTS = (
    "prompt",
    "model.prefer",
    "model.reasoning",
    "model.min_context",
    "params",
    "tools.function",
    "tools.toolset",
    "tools.agent",
    "tools.remote",
    "mcp.local",
    "mcp.remote",
    "mcp.registered",
    "mcp.tool_allowlist",
    "skills",
    "events.session",
    "events.turn",
    "events.tool",
    "events.response",
    "events.extension",
    "guards.ask",
    "extensions",
    "memory",
    "knowledge",
    "sessions.resume",
    "output.json",
    "output.ui",
    "io.input.image",
    "io.input.audio",
    "io.input.video",
    "io.input.file",
    "io.output.image",
    "io.output.audio",
    "io.output.video",
    "io.output.file",
)

#: The io capability parts (agent/v1 §5.5), which the core enforces itself.
IO_PARTS = tuple(part for part in CAPABILITY_PARTS if part.startswith("io."))

CapabilityMatrix: TypeAlias = dict[str, Capability]

_LABELS = {
    "prompt": "`prompt` / `prompt_ref`",
    "model.prefer": "`model.prefer`",
    "model.reasoning": "`model.reasoning`",
    "model.min_context": "`model.min_context`",
    "params": "`params`",
    "tools.function": "function tools",
    "tools.toolset": "tool sets (`use:`)",
    "tools.agent": "agent tools (sub-agents)",
    "tools.remote": "remote agent tools (`remote:`)",
    "mcp.local": "MCP, local (stdio)",
    "mcp.remote": "MCP, remote (HTTP)",
    "mcp.registered": "MCP, registered (`mcp://`)",
    "mcp.tool_allowlist": "MCP `tools` allow-list",
    "skills": "`skills`",
    "events.session": "`on_session_start`, `on_session_end`",
    "events.turn": "`before_turn`, `after_turn`",
    "events.tool": "`before_tool_call`, `after_tool_call`",
    "events.response": "`before_response`",
    "events.extension": "extension-defined events",
    "guards.ask": "guard verdict `ask`",
    "extensions": "extension blocks",
    "memory": "`memory` (recall and remember)",
    "knowledge": "`knowledge` (search)",
    "sessions.resume": "resuming a stored session",
    "output.json": "`output` (`kind: json`)",
    "output.ui": "`output` (`kind: ui`, ui@1)",
    "io.input.image": "io: image input",
    "io.input.audio": "io: audio input",
    "io.input.video": "io: video input",
    "io.input.file": "io: file input",
    "io.output.image": "io: image output",
    "io.output.audio": "io: audio output",
    "io.output.video": "io: video output",
    "io.output.file": "io: file output",
}


def capability_table(matrix: CapabilityMatrix) -> str:
    """The capability matrix as a Markdown table, as each adapter's README shows it. Every part needs a row."""
    missing = [part for part in CAPABILITY_PARTS if part not in matrix]
    if missing:
        raise KeyError(f"the capability matrix has no row for {', '.join(missing)}")
    rows = [f"| {_LABELS[part]} | {matrix[part].support} | {matrix[part].note} |" for part in CAPABILITY_PARTS]
    return "\n".join(["| Part | Support | How |", "| --- | --- | --- |", *rows])


_CREW_LABELS = {
    "native_subagents": "Runs crew delegates as the harness's own sub-agents (orchestrator@1).",
    "parallel_sessions": "Runs several sessions at once (committee@1 `parallel`).",
    "structured_output": "Returns output that follows a JSON Schema.",
    "streaming": "Streams a reply as it is produced.",
    "cost_reporting": "Reports what each turn cost (crew `limits.budget_usd`).",
}


def crew_capability_table(crew: CrewCapabilities) -> str:
    """The crew capability flags as a Markdown table, as each adapter's README shows it."""
    rows = [f"| `{c}` | {'yes' if crew[c] else 'no'} | {_CREW_LABELS[c]} |" for c in CREW_CAPABILITIES]
    return "\n".join(["| Capability | Supported | Meaning |", "| --- | --- | --- |", *rows])


_SESSION = {"on_session_start", "on_session_end"}
_TURN = {"before_turn", "after_turn"}
_TOOL = {"before_tool_call", "after_tool_call"}
_MEMORY = {"before_memory_write", "after_recall", "on_memory_forget"}


def parts_used(agent: ResolvedAgent) -> list[tuple[str, str]]:
    """The capability parts an agent uses, each with where it uses it."""
    used: list[tuple[str, str]] = [("prompt", "/prompt")]
    if agent.model is not None:
        if agent.model.prefer:
            used.append(("model.prefer", "/model/prefer"))
        if agent.model.reasoning is not None:
            used.append(("model.reasoning", "/model/reasoning"))
        if agent.model.min_context is not None:
            used.append(("model.min_context", "/model/min_context"))
    if agent.params:
        used.append(("params", "/params"))
    for tool in agent.tools:
        if tool.kind == "agent":
            used.append(("tools.agent", tool.source))
        elif tool.kind == "remote":
            used.append(("tools.remote", tool.source))
        elif tool.source.startswith("/"):
            used.append(("tools.function", tool.source))
        else:
            used.append(("tools.toolset", f"/tools ({tool.source})"))
    for server in agent.mcp:
        pointer = f"/mcp/{server.name}"
        used.append(("mcp.remote" if server.transport == "http" else "mcp.local", pointer))
        if server.ref is not None:
            used.append(("mcp.registered", pointer))
        if server.tools is not None:
            used.append(("mcp.tool_allowlist", f"{pointer}/tools"))
    if agent.skills:
        used.append(("skills", "/skills"))
    for section, by_event in (("hooks", agent.hooks), ("guards", agent.guards)):
        for event, entries in by_event.items():
            if not entries:
                continue
            pointer = f"/{section}/{event}"
            if event in _SESSION:
                used.append(("events.session", pointer))
            elif event in _TURN:
                used.append(("events.turn", pointer))
            elif event in _TOOL:
                used.append(("events.tool", pointer))
            elif event == "before_response":
                used.append(("events.response", pointer))
            elif event in _MEMORY:
                used.append(("memory", pointer))
            else:
                used.append(("events.extension", pointer))
    for ext in agent.extensions:
        used.extend(("extensions", f"/{key}") for key in ext.blocks)
    used.extend(("memory", f"/memory/{memory.name}") for memory in agent.memory)
    used.extend(("knowledge", f"/knowledge/{source.name}") for source in agent.knowledge)
    if agent.output is not None:
        used.append(("output.ui" if agent.output.kind == "ui" else "output.json", "/output"))
    for direction in ("input", "output"):
        for modality in MODALITIES:
            if getattr(getattr(agent.io, direction), modality) is not None:
                used.append((f"io.{direction}.{modality}", f"/io/{direction}/{modality}"))
    return used


_UNDECLARED = Capability("unsupported", "the harness does not declare this part")


def unsupported_issues(agent: ResolvedAgent, matrix: CapabilityMatrix) -> list[UnsupportedIssue]:
    """Every use of a part the matrix marks unsupported. A part an older matrix has no row for counts as unsupported."""
    return [
        UnsupportedIssue(part, pointer, matrix.get(part, _UNDECLARED).note)
        for part, pointer in parts_used(agent)
        if matrix.get(part, _UNDECLARED).support == "unsupported"
    ]


def assert_supported(harness: str, agent: ResolvedAgent, matrix: CapabilityMatrix, extra: list[UnsupportedIssue] | None = None) -> None:
    """Raise UnsupportedFeatureError if the agent uses anything the harness cannot carry."""
    issues = [*unsupported_issues(agent, matrix), *(extra or [])]
    if issues:
        raise UnsupportedFeatureError(harness, issues)
