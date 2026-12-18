"""Guard evaluation and hook dispatch for one session, following agent/v1 §7.3 and §7.4."""

from __future__ import annotations

import contextlib
import inspect
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field, replace
from typing import Any, Literal, Protocol, TypeAlias

from crewcompose import path_glob_match

from .handlers import GuardDecision, HandlerRegistry, PolicyEvent, SessionInfo
from .types import HandlerEntry, Match


class PolicySource(Protocol):
    """Where a policy's hooks and guards come from: an agent, or a crew."""

    @property
    def hooks(self) -> dict[str, list[HandlerEntry]]: ...

    @property
    def guards(self) -> dict[str, list[HandlerEntry]]: ...


#: The event fields `match:` can narrow on: the Match attribute and the PolicyEvent attribute.
_MATCH_KEYS = ("tool", "mcp", "skill", "memory", "knowledge", "from_", "to", "component", "media")


def glob_match(glob: str, name: str) -> bool:
    """Whether `name` matches a glob: `*` is any run of characters, `?` exactly one, everything else itself."""
    pattern = "".join(".*" if ch == "*" else "." if ch == "?" else re.escape(ch) for ch in glob)
    return re.fullmatch(pattern, name, flags=re.DOTALL) is not None


def matches(match: Match | None, event: PolicyEvent) -> bool:
    """An entry runs only if every key its `match` gives matches; a key the event does not involve never matches.

    `component` holds a whole UI tree's components, and `media` the event's file parts' media types;
    each matches if any of its values does. `path` (with `access`) matches when one of the call's path
    arguments does, and `host` when one of its URL arguments' hosts does.
    """
    if match is None:
        return True
    for key in _MATCH_KEYS:
        globs = getattr(match, key)
        if globs is None:
            continue
        value = getattr(event, key)
        values = [] if value is None else value if isinstance(value, list) else [value]
        if not any(glob_match(g, v) for g in globs for v in values):
            return False
    if match.path is not None or match.access is not None:
        hit = any(
            (match.path is None or any(path_glob_match(g, path) for g in match.path))
            and (match.access is None or match.access == access)
            for path, access in event.paths or []
        )
        if not hit:
            return False
    return match.host is None or any(glob_match(g.lower(), h.lower()) for h in event.hosts or [] for g in match.host)


@dataclass(slots=True)
class ApprovalRequest:
    event: PolicyEvent
    #: The guards that asked.
    handlers: list[str]
    reasons: list[str]


#: Obtains the user's decision when a guard says `ask`. Returning False (or having no approver) denies.
Approver: TypeAlias = Callable[[ApprovalRequest], "bool | Awaitable[bool]"]


@dataclass(slots=True)
class Decision:
    verdict: Literal["allow", "deny"]
    #: Why the action was denied.
    reason: str | None = None
    #: True when an `ask` was resolved.
    asked: bool = False


@dataclass(frozen=True, slots=True)
class RuntimeVerdict:
    """What a guard layer the runtime owns said about an event, decided before the agent's guards run (§7.4).

    The emulated workspace guard. A deny is final; None leaves the decision to the agent's guards.
    """

    #: The name for the layer, e.g. `workspace`.
    name: str
    decision: Decision | None


@dataclass(slots=True)
class HookFailure:
    event: str
    handler: str
    error: BaseException


@dataclass(frozen=True, slots=True)
class GuardTrace:
    """What one guard said about an event. A guard that raised (or is not registered) shows as `error`, which denies."""

    handler: str
    verdict: Literal["allow", "deny", "ask", "error"]
    reason: str | None = None


@dataclass(frozen=True, slots=True)
class HookTrace:
    """Whether one hook ran cleanly."""

    handler: str
    ok: bool
    error: str | None = None


@dataclass(slots=True)
class PolicyTrace:
    """One evaluated event, as an observer sees it: each guard's verdict, the approver's answer, the decision and each hook.

    Events with no hooks or guards attached are reported too, so an observer sees the whole session.
    """

    event: PolicyEvent
    decision: Decision
    guards: list[GuardTrace] = field(default_factory=list)
    hooks: list[HookTrace] = field(default_factory=list)
    #: Present when a guard said `ask`: the guards that asked, and whether the approver approved.
    approval: tuple[list[str], bool] | None = None


#: Receives every evaluated event. It may return an awaitable, which the policy awaits (run tracking
#: uses this to deliver a finished run before the session's close returns). It must not raise; if it does, the error is ignored.
PolicyObserver: TypeAlias = Callable[[PolicyTrace], "Awaitable[None] | None"]


async def _maybe_await(value: Any) -> Any:
    return await value if inspect.isawaitable(value) else value


@dataclass
class Policy:
    """Evaluates an agent's (or a crew's) guards and runs its hooks for one session."""

    agent: PolicySource
    session: SessionInfo
    handlers: HandlerRegistry
    approve: Approver | None = None
    on_hook_error: Callable[[HookFailure], None] | None = None
    hook_failures: list[HookFailure] = field(default_factory=list)
    #: Called after every event is evaluated, for tracing, telemetry and audit.
    observe: PolicyObserver | None = None

    def watches(self, event: str) -> bool:
        """Whether any guard or hook is attached to `event`."""
        return bool(self.agent.guards.get(event)) or bool(self.agent.hooks.get(event))

    def guarded(self, event: str) -> bool:
        """Whether any guard is attached to `event`."""
        return bool(self.agent.guards.get(event))

    async def evaluate(
        self,
        name: str,
        data: dict[str, Any] | None = None,
        *,
        tool: str | None = None,
        mcp: str | None = None,
        skill: str | None = None,
        memory: str | None = None,
        knowledge: str | None = None,
        from_: str | None = None,
        to: str | None = None,
        component: list[str] | None = None,
        media: list[str] | None = None,
        paths: list[tuple[str, Literal["read", "write"]]] | None = None,
        hosts: list[str] | None = None,
        runtime: RuntimeVerdict | None = None,
    ) -> Decision:
        """Evaluate guards and run hooks for one event, after a runtime layer's verdict when there is one.

        `media` is the media types of the event's file parts.
        """
        event = PolicyEvent(
            name=name,
            data=data or {},
            session=self.session,
            tool=tool,
            mcp=mcp,
            skill=skill,
            memory=memory,
            knowledge=knowledge,
            from_=from_,
            to=to,
            component=component,
            media=media,
            paths=paths,
            hosts=hosts,
        )
        trace = PolicyTrace(event, Decision("allow"))
        layer = runtime.decision if runtime is not None else None
        trace.decision = decision = (
            layer
            if layer is not None and layer.verdict == "deny"
            else await self._guards(event, self.agent.guards.get(name, []), trace)
        )
        await self._hooks(event, self.agent.hooks.get(name, []), decision.verdict, trace)
        if self.observe is not None:
            with contextlib.suppress(Exception):  # an observer never changes the outcome
                await _maybe_await(self.observe(trace))
        return decision

    async def _guards(self, event: PolicyEvent, entries: list[HandlerEntry], trace: PolicyTrace) -> Decision:
        asking: list[str] = []
        reasons: list[str] = []
        for entry in entries:
            if not matches(entry.match, event):
                continue
            guard = self.handlers.get_guard(entry.handler)
            try:
                if guard is None:
                    raise LookupError(f'guard handler "{entry.handler}" is not registered')
                result = await _maybe_await(guard(event, entry.with_))
                decision = result if isinstance(result, GuardDecision) else GuardDecision(result)
            except Exception as error:
                reason = f'guard "{entry.handler}" failed: {error}'
                trace.guards.append(GuardTrace(entry.handler, "error", reason))
                return Decision("deny", reason)
            trace.guards.append(GuardTrace(entry.handler, decision.verdict, decision.reason))
            if decision.verdict == "deny":
                return Decision("deny", decision.reason or f'denied by guard "{entry.handler}"')
            if decision.verdict == "ask":
                asking.append(entry.handler)
                if decision.reason:
                    reasons.append(decision.reason)
        if not asking:
            return Decision("allow")
        approved = False
        if self.approve is not None:
            try:
                approved = bool(await _maybe_await(self.approve(ApprovalRequest(event, asking, reasons))))
            except Exception:
                approved = False
        trace.approval = (asking, approved)
        if approved:
            return Decision("allow", asked=True)
        reason = (
            f"the user declined (asked by {', '.join(asking)})"
            if self.approve is not None
            else f"approval required by {', '.join(asking)} but no approver is configured"
        )
        return Decision("deny", reason, asked=True)

    async def _hooks(
        self, event: PolicyEvent, entries: list[HandlerEntry], verdict: Literal["allow", "deny"], trace: PolicyTrace
    ) -> None:
        for entry in entries:
            if not matches(entry.match, event):
                continue
            try:
                hook = self.handlers.get_hook(entry.handler)
                if hook is None:
                    raise LookupError(f'hook handler "{entry.handler}" is not registered')
                observed = replace(event, verdict=verdict)
                await _maybe_await(hook(observed, entry.with_))
                trace.hooks.append(HookTrace(entry.handler, True))
            except Exception as error:
                trace.hooks.append(HookTrace(entry.handler, False, str(error)))
                failure = HookFailure(event.name, entry.handler, error)
                self.hook_failures.append(failure)
                if self.on_hook_error is not None:
                    self.on_hook_error(failure)
