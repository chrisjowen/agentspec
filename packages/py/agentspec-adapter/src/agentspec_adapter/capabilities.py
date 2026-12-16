"""What each harness carries natively, emulates, or cannot carry."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal, TypeAlias

from .errors import UnsupportedFeatureError, UnsupportedIssue
from .types import ResolvedAgent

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
)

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
}


def capability_table(matrix: CapabilityMatrix) -> str:
    """The capability matrix as a Markdown table, as each adapter's README shows it."""
    rows = [f"| {_LABELS[part]} | {matrix[part].support} | {matrix[part].note} |" for part in CAPABILITY_PARTS]
    return "\n".join(["| Part | Support | How |", "| --- | --- | --- |", *rows])


_SESSION = {"on_session_start", "on_session_end"}
_TURN = {"before_turn", "after_turn"}
_TOOL = {"before_tool_call", "after_tool_call"}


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
            else:
                used.append(("events.extension", pointer))
    for ext in agent.extensions:
        used.extend(("extensions", f"/{key}") for key in ext.blocks)
    return used


def unsupported_issues(agent: ResolvedAgent, matrix: CapabilityMatrix) -> list[UnsupportedIssue]:
    """Every use of a part the matrix marks unsupported."""
    return [UnsupportedIssue(part, pointer, matrix[part].note) for part, pointer in parts_used(agent) if matrix[part].support == "unsupported"]


def assert_supported(harness: str, agent: ResolvedAgent, matrix: CapabilityMatrix, extra: list[UnsupportedIssue] | None = None) -> None:
    """Raise UnsupportedFeatureError if the agent uses anything the harness cannot carry."""
    issues = [*unsupported_issues(agent, matrix), *(extra or [])]
    if issues:
        raise UnsupportedFeatureError(harness, issues)
