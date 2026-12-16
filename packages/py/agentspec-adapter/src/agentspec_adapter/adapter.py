"""The strategy interface every harness adapter implements, and what the runtime hands it."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any, Protocol, TypeAlias

from .capabilities import CapabilityMatrix
from .policy import Policy
from .types import JsonSchema, McpServerSpec, ModelPreferences, ResolvedAgent, SkillSpec


@dataclass(frozen=True, slots=True)
class ToolContext:
    """What a tool implementation receives besides its arguments."""

    session_id: str
    agent: str
    params: dict[str, Any]


#: A host implementation of a function tool. Its return value is sent to the model (strings as-is, anything else as JSON).
ToolImplementation: TypeAlias = Callable[[dict[str, Any], ToolContext], Any]


@dataclass(slots=True)
class BoundTool:
    """A tool ready for a harness: its declaration plus a bound implementation. Guards are applied by the adapter."""

    name: str
    description: str
    parameters: JsonSchema
    kind: str
    invoke: Callable[[dict[str, Any]], Awaitable[str]]


@dataclass(frozen=True, slots=True)
class ToolCallInfo:
    #: The harness's name for the tool, e.g. `mcp__github__search_issues`.
    harness_name: str
    #: The name agent/v1 matches against: the agent's tool name, or the name an MCP server publishes.
    tool: str
    args: dict[str, Any]
    #: The MCP server key, for MCP tools.
    mcp: str | None = None


@dataclass(frozen=True, slots=True)
class GateDecision:
    allowed: bool
    reason: str | None = None


class ToolCallGate(Protocol):
    """How a harness reports tool calls to the session's guards and hooks, from its own interception point."""

    async def before(self, call: ToolCallInfo) -> GateDecision:
        """`before_tool_call`: on deny the call must not run and the model is told why."""
        ...

    async def after(self, call: ToolCallInfo, result: str, is_error: bool) -> GateDecision:
        """`after_tool_call`: on deny the result is withheld from the model."""
        ...


@dataclass(slots=True)
class SessionPlan:
    """Everything an adapter needs to start one harness session, with all host bindings applied."""

    agent: ResolvedAgent
    session_id: str
    #: The system prompt after extension appliers and prompt rendering.
    prompt: str
    model: ModelPreferences | None
    #: Validated params with defaults applied.
    params: dict[str, Any]
    #: Function, tool-set and agent tools, bound to implementations.
    tools: list[BoundTool]
    #: MCP servers with `${secret:NAME}` placeholders filled.
    mcp: list[McpServerSpec]
    skills: list[SkillSpec]
    gate: ToolCallGate
    policy: Policy


class HarnessSession(Protocol):
    """One running harness session."""

    async def send(self, text: str) -> str:
        """Process one user turn; return the response text."""
        ...

    async def close(self) -> None: ...


class HarnessAdapter(Protocol):
    """The strategy interface: one implementation per harness.

    The shared runtime (`create_agent`) loads, validates and resolves the agent, binds tools,
    handlers, secrets and params, runs the session- and turn-level events, and asks the
    adapter only to map the plan onto its harness.
    """

    #: Stable harness id, e.g. `deepagents`.
    id: str
    #: What this harness carries natively, emulates or cannot carry.
    capabilities: CapabilityMatrix

    def prepare(self, agent: ResolvedAgent) -> None:
        """Check the agent before any session starts (UnsupportedFeatureError, BindingError)."""
        ...

    async def create_session(self, plan: SessionPlan) -> HarnessSession:
        """Map a session plan onto the harness."""
        ...
