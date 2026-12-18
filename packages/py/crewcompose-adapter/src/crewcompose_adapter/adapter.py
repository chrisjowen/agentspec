"""The strategy interface every harness adapter implements, and what the runtime hands it."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Protocol, TypeAlias

from .capabilities import CapabilityMatrix
from .context import ContextManager
from .fallback import ModelFallback
from .limits import SessionMeter
from .media import Part, TextPart
from .policy import Policy
from .sessions.recorder import HistoryTurn
from .types import JsonSchema, McpServerSpec, ModelPreferences, ResolvedAgent, SkillSpec

if TYPE_CHECKING:
    from .crew.types import CrewCapabilities
    from .output import OutputPlan

#: Distinguishes "no value was given" from a value that is legitimately JSON `null`, for fields
#: (`HarnessTurn.output`, `Answer.output`) a bare `None` default cannot tell apart from a null answer.
UNSET: Any = object()


@dataclass(frozen=True, slots=True)
class ToolContext:
    """What a tool implementation receives besides its arguments."""

    session_id: str
    agent: str
    params: dict[str, Any]
    #: The secrets this tool uses (by `used_by`, or its binding's published secrets), and nothing else (agent/v1 §10.3).
    secrets: dict[str, str] = field(default_factory=dict)
    #: The declared environment values this tool uses.
    environment: dict[str, str] = field(default_factory=dict)


#: A host implementation of a function tool. Its return value is sent to the model: strings as-is,
#: a list of message parts (TextPart and FilePart) as parts, anything else as JSON.
ToolImplementation: TypeAlias = Callable[[dict[str, Any], ToolContext], Any]


@dataclass(slots=True)
class BoundTool:
    """A tool ready for a harness: its declaration plus a bound implementation. Guards are applied by the adapter."""

    name: str
    description: str
    parameters: JsonSchema
    #: `function`, or `agent` for sub-agents, remote agents and a crew lead's delegates.
    kind: str
    #: The result as text. Raises MediaError if the result has file parts: a harness that carries media calls `invoke_parts`.
    invoke: Callable[[dict[str, Any]], Awaitable[str]]
    #: For an MCP server's tool bound as a function (an eval double): the server's key, which the gate reports as the call's `mcp`.
    mcp: str | None = None
    #: The result as message parts, every file part already checked against the agent's `io.input`.
    #: Left out, it is the text of `invoke` as one text part.
    invoke_parts: Callable[[dict[str, Any]], Awaitable[list[Part]]] = None  # type: ignore[assignment]

    def __post_init__(self) -> None:
        if self.invoke_parts is None:
            invoke = self.invoke

            async def invoke_parts(args: dict[str, Any]) -> list[Part]:
                return [TextPart(await invoke(args))]

            self.invoke_parts = invoke_parts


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

    async def after(
        self, call: ToolCallInfo, result: str, is_error: bool, parts: list[Part] | None = None
    ) -> GateDecision:
        """`after_tool_call`: on deny the result is withheld from the model. `parts` are the result's message parts, when it has files."""
        ...


@dataclass(frozen=True, slots=True)
class DelegationResult:
    """What a crew delegation answered, as the lead must be shown it."""

    allowed: bool
    #: The answer, or why it was withheld.
    text: str
    reason: str | None = None


class DelegationGate(Protocol):
    """A crew delegation the harness runs with its own sub-agent feature.

    The adapter reports each delegation here, from the same interception point it gates tool
    calls at, so the crew's message guards and the delegate's own turn events still run.
    """

    async def before(self, task: str) -> GateDecision:
        """Before the sub-agent runs. On deny it must not run and the lead is told `reason`."""
        ...

    async def after(self, task: str, result: str) -> DelegationResult:
        """After it answered. `text` is what the lead must be shown."""
        ...


@dataclass(frozen=True, slots=True)
class PlanWorkspace:
    """A session's workspace, absolute, when a boundary applies: the harness's working directory is `cwd`."""

    root: str
    cwd: str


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
    #: The session's limits (§7.5). Adapters that emulate `limits.steps` await `step()` before
    #: every model call; those that emulate `limits.tokens` report each call's `usage()`. The
    #: core counts turns, tool calls (through `gate`), wall-clock time and turn costs itself.
    limits: SessionMeter
    #: The session's model fallback (§5.6), for adapters that declare `model.fallback`: set
    #: `current` to the family chosen at start, report each failed model call to `failed()`
    #: (with the error mapped to a ModelError class) and act on its decision.
    fallback: ModelFallback
    #: Crew delegates to run as native sub-agents. Empty unless the adapter declares
    #: `crew["native_subagents"]` and a crew's pattern asked for them.
    subagents: list[SubAgentPlan] = field(default_factory=list)
    #: A resumed session's earlier exchanges, oldest first, to seed the harness conversation with.
    #: Empty unless the adapter declares `sessions.resume` native; otherwise the core puts them in the prompt instead.
    history: list[HistoryTurn] = field(default_factory=list)
    #: The session's workspace, when a boundary applies (agent/v1 §6.6).
    workspace: PlanWorkspace | None = None
    #: The context policy (§5.7), for adapters that declare `model.context`; None when the agent has none.
    context: ContextManager | None = None
    #: The agent's declared output (§5.4), when it has one. With `emulated` the runtime has
    #: already added the `respond` tool and its instructions; a native adapter has its harness
    #: produce a value matching `schema` and returns it as `HarnessTurn.output`.
    output: OutputPlan | None = None


@dataclass(slots=True)
class SubAgentPlan:
    """A crew delegate the lead's harness runs as a native sub-agent."""

    #: The member's name: the sub-agent's name in the harness and the tool name the lead's guards match.
    name: str
    description: str
    #: The delegate's own plan: its prompt, model, tools (bound, gated by its own guards) and skills.
    plan: SessionPlan
    delegation: DelegationGate


@dataclass(frozen=True, slots=True)
class TokenUsage:
    """The tokens a turn used, as the harness reports them."""

    #: The model that answered, as the provider names it.
    model: str | None = None
    input_tokens: int | None = None
    output_tokens: int | None = None


@dataclass(frozen=True, slots=True)
class HarnessTurn:
    """What a harness returns for one user turn, when it has more to say than the text."""

    text: str
    #: What the turn cost, for adapters that declare `crew["cost_reporting"]`.
    cost_usd: float | None = None
    #: The model and tokens the turn used, when the harness reports them. Telemetry and run tracking read it.
    usage: TokenUsage | None = None
    #: The answer's structured value, from a harness with native structured output (`output.json`
    #: or `output.ui` declared `native`). The runtime validates it; an adapter never repairs it.
    #: `UNSET` (the default) when the adapter did not produce one; `None` is a legitimate JSON `null`.
    output: Any = UNSET
    #: The response as message parts, when it has files (agent/v1 §5.5); `text` is then its text parts joined.
    parts: list[Part] | None = None


class HarnessSession(Protocol):
    """One running harness session.

    A harness that declares any `io.input` flag also implements `async send_parts(parts: list[Part])
    -> str | HarnessTurn`: a turn with file parts, in order (every file part has its bytes). A
    wall-clock limit cancels it the same way as `send`.
    """

    async def send(self, text: str) -> str | HarnessTurn:
        """Process one user turn; return the response text, or a HarnessTurn with its cost.

        When a wall-clock limit ends the turn the task running `send` is cancelled: stop the
        loop and in-flight calls. Work the harness runs in other tasks can watch
        `plan.limits.cancelled`.
        """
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
    #: What this harness can do for a crew (crew/v1). Optional: an adapter without it has no crew capabilities.
    crew: CrewCapabilities
    # Optional: `tool_arguments: dict[str, ToolArguments]`, the path and URL arguments of the harness's
    # built-in tools by harness tool name, for the emulated workspace guard (agent/v1 §6.6). A built-in
    # marked `unbounded` (a shell) is denied while a required workspace applies.

    def prepare(self, agent: ResolvedAgent) -> None:
        """Check the agent before any session starts (UnsupportedFeatureError, BindingError)."""
        ...

    async def create_session(self, plan: SessionPlan) -> HarnessSession:
        """Map a session plan onto the harness."""
        ...
