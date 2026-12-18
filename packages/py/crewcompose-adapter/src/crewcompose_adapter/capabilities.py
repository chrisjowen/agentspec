"""What each harness carries natively, emulates, or cannot carry."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal, TypeAlias

from crewcompose import CREW_CAPABILITIES

from .errors import UnsupportedFeatureError, UnsupportedIssue
from .media import MODALITIES
from .types import McpServerSpec, ResolvedAgent, WorkspaceSpec

if TYPE_CHECKING:
    from .crew.types import CrewCapabilities
    from .limits import AgentLimits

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
    "model.fallback",
    "model.context",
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
    "limits.steps",
    "limits.tokens",
    "extensions",
    "memory",
    "knowledge",
    "sessions.resume",
    "workspace.fs",
    "workspace.network",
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

#: Parts the core carries out itself (io, model fallback, model context), so no adapter can drop
#: them silently: the agent must refuse to load when the harness marks one of these unsupported.
CORE_PARTS = (*IO_PARTS, "model.fallback", "model.context")

CapabilityMatrix: TypeAlias = dict[str, Capability]

_LABELS = {
    "prompt": "`prompt` / `prompt_ref`",
    "model.prefer": "`model.prefer`",
    "model.reasoning": "`model.reasoning`",
    "model.min_context": "`model.min_context`",
    "model.fallback": "`model.fallback` (switching models mid-session)",
    "model.context": "`model.context` (compact, truncate or fail)",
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
    "limits.steps": "`limits.max_steps`",
    "limits.tokens": "`limits.tokens`",
    "extensions": "extension blocks",
    "memory": "`memory` (recall and remember)",
    "knowledge": "`knowledge` (search)",
    "sessions.resume": "resuming a stored session",
    "workspace.fs": "`workspace` paths (`cwd`, `read`, `write`, `deny`)",
    "workspace.network": "`workspace.network.allow`",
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

#: The workspace parts; with `enforce: best_effort` an unsupported one is reported, not refused.
_WORKSPACE_PARTS = ("workspace.fs", "workspace.network")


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
    delegate_usage_reporting = crew.get("delegate_usage_reporting", False)
    rows.append(
        f"| `delegate_usage_reporting` | {'yes' if delegate_usage_reporting else 'no'} | "
        "Attributes a native sub-agent's own usage separately from the lead's total turn (CREW_SPEC.md §12). |"
    )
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
        if agent.model.fallback is not None:
            used.append(("model.fallback", "/model/fallback"))
        if agent.model.context is not None:
            used.append(("model.context", "/model/context"))
    caps = agent.limits.caps if agent.limits is not None else {}
    if "max_steps" in caps:
        used.append(("limits.steps", "/limits/max_steps"))
    if any(cap in caps for cap in ("tokens.input", "tokens.output", "tokens.total")):
        used.append(("limits.tokens", "/limits/tokens"))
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
    if agent.workspace is not None:
        used.extend((part, "/workspace") for part in _WORKSPACE_PARTS)
    if agent.output is not None:
        used.append(("output.ui" if agent.output.kind == "ui" else "output.json", "/output"))
    for direction in ("input", "output"):
        for modality in MODALITIES:
            if getattr(getattr(agent.io, direction), modality) is not None:
                used.append((f"io.{direction}.{modality}", f"/io/{direction}/{modality}"))
    return used


_UNDECLARED = Capability("unsupported", "the harness does not declare this part")


def _workspace_gaps(
    mcp: tuple[McpServerSpec, ...] | list[McpServerSpec], matrix: CapabilityMatrix
) -> list[UnsupportedIssue]:
    """Where a workspace cannot be enforced at the strength it asks for.

    An unsupported workspace part, and a local MCP server when the harness only emulates the
    boundary (the emulated guard sees tool calls, not what a server process does on its own).
    """
    gaps = [
        UnsupportedIssue(part, "/workspace", matrix[part].note)
        for part in _WORKSPACE_PARTS
        if matrix[part].support == "unsupported"
    ]
    emulated = [part for part in _WORKSPACE_PARTS if matrix[part].support == "emulated"]
    for server in mcp:
        if server.transport == "stdio" and emulated:
            gaps.append(
                UnsupportedIssue(
                    emulated[0],
                    f"/mcp/{server.name}",
                    "a local MCP server's own file and network access is outside the emulated workspace guard",
                )
            )
    return gaps


def unsupported_issues(agent: ResolvedAgent, matrix: CapabilityMatrix) -> list[UnsupportedIssue]:
    """Every use of a part the matrix marks unsupported, and every workspace gap a `required` workspace cannot accept.

    A part an older matrix has no row for counts as unsupported. A limit that cannot be counted is
    `limit-unsupported` (§7.5).
    """
    issues = [
        UnsupportedIssue(
            part,
            pointer,
            matrix.get(part, _UNDECLARED).note,
            "limit-unsupported" if part.startswith("limits.") else None,
        )
        for part, pointer in parts_used(agent)
        if part not in _WORKSPACE_PARTS and matrix.get(part, _UNDECLARED).support == "unsupported"
    ]
    if agent.workspace is not None and agent.workspace.enforce == "required":
        issues.extend(_workspace_gaps(agent.mcp, matrix))
    return issues


def workspace_notices(agent: ResolvedAgent, matrix: CapabilityMatrix) -> list[UnsupportedIssue]:
    """What a `best_effort` workspace leaves unenforced on this harness, for the operator (agent/v1 §6.6)."""
    if agent.workspace is None or agent.workspace.enforce != "best_effort":
        return []
    return [
        UnsupportedIssue(g.part, g.pointer, f"not enforced: {g.message}") for g in _workspace_gaps(agent.mcp, matrix)
    ]


def override_workspace_issues(
    mcp: tuple[McpServerSpec, ...] | list[McpServerSpec], override: WorkspaceSpec, matrix: CapabilityMatrix
) -> list[UnsupportedIssue]:
    """Where a crew or parent's `overrides.workspace` cannot be enforced on a member's harness.

    Its `enforce` (default `required`) can ask for a strength the member's own workspace (if
    any) does not already require: this is the same refusal a `required` workspace gets at bind
    time, so a crew cannot grant a member a boundary the harness cannot actually hold it to
    (agent/v1 §6.6).
    """
    return _workspace_gaps(mcp, matrix) if override.enforce == "required" else []


def override_workspace_notices(
    mcp: tuple[McpServerSpec, ...] | list[McpServerSpec], override: WorkspaceSpec, matrix: CapabilityMatrix
) -> list[UnsupportedIssue]:
    """What a crew or parent's `overrides.workspace` with `enforce: best_effort` leaves unenforced on a member's harness, for the operator (agent/v1 §6.6)."""
    if override.enforce != "best_effort":
        return []
    return [UnsupportedIssue(g.part, g.pointer, f"not enforced: {g.message}") for g in _workspace_gaps(mcp, matrix)]


def budget_issues(limits: AgentLimits | None, crew: CrewCapabilities | None) -> list[UnsupportedIssue]:
    """`limits.budget_usd` needs a harness that reports what turns cost (`cost_reporting`)."""
    if limits is None or "budget_usd" not in limits.caps or (crew or {}).get("cost_reporting", False):
        return []
    message = "a budget needs to count spend, and this harness does not report cost (cost_reporting)"
    return [UnsupportedIssue("limits.budget_usd", "/limits/budget_usd", message, "limit-unsupported")]


def assert_supported(
    harness: str, agent: ResolvedAgent, matrix: CapabilityMatrix, extra: list[UnsupportedIssue] | None = None
) -> None:
    """Raise UnsupportedFeatureError if the agent uses anything the harness cannot carry."""
    issues = [*unsupported_issues(agent, matrix), *(extra or [])]
    if issues:
        raise UnsupportedFeatureError(harness, issues)
