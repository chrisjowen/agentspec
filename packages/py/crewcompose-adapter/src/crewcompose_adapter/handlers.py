"""The named hook, guard, gate and judge handlers and memory and knowledge providers a host registers."""

from __future__ import annotations

import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal, TypeAlias

from crewcompose import HandlerCatalog, HandlerInfo

Verdict: TypeAlias = Literal["allow", "deny", "ask"]


@dataclass(slots=True)
class GuardDecision:
    """What a guard may return instead of a bare verdict: the verdict with a reason."""

    verdict: Verdict
    reason: str | None = None


GuardResult: TypeAlias = Verdict | GuardDecision


@dataclass(frozen=True, slots=True)
class SessionParent:
    """The session or crew run a session was started from."""

    #: The parent session's id, or the crew run's.
    id: str
    #: The parent's tool call that started this session, for a sub-agent.
    tool: str | None = None


@dataclass(slots=True)
class SessionInfo:
    id: str
    #: The agent's name, or the crew's for crew events.
    agent: str
    params: dict[str, Any]
    #: What this session runs inside: the crew run for a member, or the session and tool call for a sub-agent. Telemetry nests spans by it.
    parent: SessionParent | None = None


@dataclass(slots=True)
class PolicyEvent:
    """One event as handlers see it."""

    #: Event name, e.g. `before_tool_call`.
    name: str
    #: Event payload: `input`, `args`, `result`, `response`, ... depending on the event.
    data: dict[str, Any]
    session: SessionInfo
    #: For tool events: the tool's name as the agent knows it (MCP tools use the name their server publishes).
    tool: str | None = None
    #: For MCP tool events: the server's key under `mcp`.
    mcp: str | None = None
    #: For events caused by a skill.
    skill: str | None = None
    #: For memory events (`before_memory_write`, `after_recall`, `on_memory_forget`): the memory's name.
    memory: str | None = None
    #: For `after_recall` on a knowledge search: the knowledge source's name.
    knowledge: str | None = None
    #: For hooks: the final verdict of the event's guards.
    verdict: Literal["allow", "deny"] | None = None
    #: For crew message events: the sender (`from`) and the recipient.
    from_: str | None = None
    to: str | None = None
    #: For tool events: the path arguments the call names, relative to the workspace root (agent/v1 §6.6), as (path, access).
    paths: list[tuple[str, Literal["read", "write"]]] | None = None
    #: For tool events: the hosts of the URL arguments the call names.
    hosts: list[str] | None = None
    #: ui@1 events: every component in the UI tree, in walk order. `match: { component }` matches any of them.
    component: list[str] | None = None
    #: Media types of the event's file parts (agent/v1 §5.5): a turn's input, a response, a tool's file arguments or result.
    media: list[str] | None = None


GuardHandler: TypeAlias = Callable[[PolicyEvent, dict[str, Any]], "GuardResult | Awaitable[GuardResult]"]
HookHandler: TypeAlias = Callable[[PolicyEvent, dict[str, Any]], "Awaitable[None] | None"]


@dataclass(frozen=True, slots=True)
class JudgeRequest:
    """What a judge is asked to assess: one eval attempt (EVALS_SPEC.md §6.4)."""

    #: The case's `id` and the `suite` it came from (and its `description`, when it has one).
    case: dict[str, Any]
    #: The user turns, or a crew's input.
    input: Any
    #: The attempt's result object (EVALS_SPEC.md §6.1).
    result: dict[str, Any]
    #: What happened, in order (EVALS_SPEC.md §6.2).
    transcript: list[dict[str, Any]]


@dataclass(frozen=True, slots=True)
class JudgeResult:
    """A judge's verdict: `passed` decides the expectation; the rest is reported.

    A judge may also return a mapping in the report's shape, `{"pass": bool, "score", "label", "reason"}`.
    """

    passed: bool
    score: float | None = None
    label: str | None = None
    reason: str | None = None


#: An eval judge registered by name (`judge: { handler: <name> }`).
JudgeHandler: TypeAlias = Callable[
    [JudgeRequest, dict[str, Any]], "JudgeResult | dict[str, Any] | Awaitable[JudgeResult | dict[str, Any]]"
]

if TYPE_CHECKING:
    from .human import GateHandler
    from .memory.types import KnowledgeProvider, MemoryProvider

_NAME = re.compile(r"^[a-z0-9][a-z0-9._-]*$")


@dataclass(slots=True)
class _Registered:
    guard: GuardHandler | None = None
    hook: HookHandler | None = None
    gate: GateHandler | None = None
    memory: MemoryProvider | None = None
    knowledge: KnowledgeProvider | None = None
    judge: JudgeHandler | None = None
    description: str | None = None
    schema: dict[str, Any] | None = None


@dataclass
class HandlerRegistry:
    """Binds the handler and provider names agent, crew and eval files use to code, and publishes the matching handlers/v1 catalogue."""

    _handlers: dict[str, _Registered] = field(default_factory=dict)

    def guard(
        self, name: str, handler: GuardHandler, *, description: str | None = None, schema: dict[str, Any] | None = None
    ) -> HandlerRegistry:
        self._entry(name, description, schema).guard = handler
        return self

    def hook(
        self, name: str, handler: HookHandler, *, description: str | None = None, schema: dict[str, Any] | None = None
    ) -> HandlerRegistry:
        self._entry(name, description, schema).hook = handler
        return self

    def gate(
        self, name: str, handler: GateHandler, *, description: str | None = None, schema: dict[str, Any] | None = None
    ) -> HandlerRegistry:
        """Register a gate decider (human@1's `handler:<name>`)."""
        self._entry(name, description, schema).gate = handler
        return self

    def memory(
        self,
        name: str,
        provider: MemoryProvider,
        *,
        description: str | None = None,
        schema: dict[str, Any] | None = None,
    ) -> HandlerRegistry:
        """Register a memory provider, named by `memory.<name>.provider` (its `schema` checks the memory's `with:`)."""
        self._entry(name, description, schema).memory = provider
        return self

    def knowledge(
        self,
        name: str,
        provider: KnowledgeProvider,
        *,
        description: str | None = None,
        schema: dict[str, Any] | None = None,
    ) -> HandlerRegistry:
        """Register a knowledge provider (a live store), named by `knowledge.<name>.provider`."""
        self._entry(name, description, schema).knowledge = provider
        return self

    def get_memory(self, name: str) -> MemoryProvider | None:
        entry = self._handlers.get(name)
        return entry.memory if entry else None

    def get_knowledge(self, name: str) -> KnowledgeProvider | None:
        entry = self._handlers.get(name)
        return entry.knowledge if entry else None

    def judge(
        self, name: str, handler: JudgeHandler, *, description: str | None = None, schema: dict[str, Any] | None = None
    ) -> HandlerRegistry:
        """Register an eval judge (EVALS_SPEC.md §6.4)."""
        self._entry(name, description, schema).judge = handler
        return self

    def get_judge(self, name: str) -> JudgeHandler | None:
        entry = self._handlers.get(name)
        return entry.judge if entry else None

    def get_gate(self, name: str) -> GateHandler | None:
        entry = self._handlers.get(name)
        return entry.gate if entry else None

    def get_guard(self, name: str) -> GuardHandler | None:
        entry = self._handlers.get(name)
        return entry.guard if entry else None

    def get_hook(self, name: str) -> HookHandler | None:
        entry = self._handlers.get(name)
        return entry.hook if entry else None

    def catalog(self) -> HandlerCatalog:
        """The handlers/v1 catalogue for validation."""
        catalog: HandlerCatalog = {}
        for name, entry in self._handlers.items():
            info: HandlerInfo = {
                "kinds": [
                    kind
                    for kind, fn in (
                        ("hook", entry.hook),
                        ("guard", entry.guard),
                        ("gate", entry.gate),
                        ("judge", entry.judge),
                        ("memory", entry.memory),
                        ("knowledge", entry.knowledge),
                    )
                    if fn is not None
                ]
            }
            if entry.description is not None:
                info["description"] = entry.description
            if entry.schema is not None:
                info["schema"] = entry.schema
            catalog[name] = info
        return catalog

    def _entry(self, name: str, description: str | None, schema: dict[str, Any] | None) -> _Registered:
        if not _NAME.match(name):
            raise ValueError(f'invalid handler name "{name}"')
        entry = self._handlers.setdefault(name, _Registered())
        if description is not None:
            entry.description = description
        if schema is not None:
            entry.schema = schema
        return entry
