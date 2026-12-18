"""An agent's `limits` (agent/v1 §7.5): parsing, crew tightening, and the meter that counts one session."""

from __future__ import annotations

import asyncio
import contextlib
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal, Protocol, TypeVar

from crewcompose import LimitCap, limit_caps

if TYPE_CHECKING:
    from .policy import Policy

T = TypeVar("T")


@dataclass(slots=True)
class AgentLimits:
    """An agent's `limits`, parsed: each declared cap as a number (durations in ms)."""

    caps: dict[LimitCap, float] = field(default_factory=dict)
    on_exceeded: Literal["end_turn", "end_session"] = "end_turn"


@dataclass(frozen=True, slots=True)
class Tokens:
    input: int = 0
    output: int = 0
    total: int = 0


@dataclass(frozen=True, slots=True)
class Usage:
    """A session's counters, as turn results, `on_limit` and `on_session_end` report them."""

    turns: int
    #: Model calls in the current (or last) turn.
    steps: int
    tool_calls: int
    tokens: Tokens
    cost_usd: float
    elapsed_ms: float


def usage_record(usage: Usage) -> dict[str, Any]:
    """A session's counters as a stored turn records them (the TypeScript adapter's `Usage` shape)."""
    tokens = {"input": usage.tokens.input, "output": usage.tokens.output, "total": usage.tokens.total}
    return {
        "turns": usage.turns,
        "steps": usage.steps,
        "toolCalls": usage.tool_calls,
        "tokens": tokens,
        "costUsd": usage.cost_usd,
        "elapsedMs": usage.elapsed_ms,
    }


@dataclass(frozen=True, slots=True)
class ReportedUsage:
    """Tokens and cost one model call (or a whole turn) reported."""

    input_tokens: int | None = None
    output_tokens: int | None = None
    cost_usd: float | None = None


def parse_limits(raw: Any) -> AgentLimits | None:
    """Parse a validated `limits` block; None when the agent declares none."""
    if not isinstance(raw, dict):
        return None
    return AgentLimits(limit_caps(raw), "end_session" if raw.get("on_exceeded") == "end_session" else "end_turn")


def tighten_limits(own: AgentLimits | None, overrides: dict[LimitCap, float] | None) -> AgentLimits | None:
    """An agent's limits tightened by a crew's `overrides.limits`: each cap is the smaller of the two."""
    if not overrides:
        return own
    caps = dict(own.caps) if own is not None else {}
    for cap, value in overrides.items():
        caps[cap] = min(value, caps.get(cap, float("inf")))
    return AgentLimits(caps, own.on_exceeded if own is not None else "end_turn")


class LimitExceededError(Exception):
    """A limit tripped: the turn (or session) ends with the status `limit-exceeded`."""

    def __init__(self, limit: LimitCap, counters: Usage) -> None:
        super().__init__(f"limit-exceeded: {limit}")
        self.limit = limit
        self.counters = counters


class LimitGate(Protocol):
    """What an adapter reports to a session's limits.

    Adapters that emulate `limits.steps` await `step()` before every model call and let its
    error end the turn; adapters that emulate `limits.tokens` report each call's usage.
    `cancelled` is set when a limit ends the turn.
    """

    async def step(self) -> None: ...

    def usage(self, reported: ReportedUsage) -> None: ...

    @property
    def cancelled(self) -> asyncio.Event: ...


@dataclass(slots=True)
class ExternalCancellation:
    """A calling session's own wall-clock cancellation, cascaded into a nested turn (§7.5).

    `event` fires when the calling session cancels; `reason` is the limit that tripped it,
    read live off the calling session's meter so it is set by the time `event` fires.
    """

    event: asyncio.Event
    _meter: SessionMeter

    @property
    def reason(self) -> LimitExceededError | None:
        return self._meter.tripped


#: How long a turn may take to wind down after a wall-clock limit cancelled it before the session is ended.
GRACE_S = 2.0


def _now() -> float:
    return time.monotonic() * 1000


class SessionMeter:
    """Counts one session against its limits, enforced before the agent's guards (§7.5).

    A trip first fires `on_limit`; when guards are attached and allow, the cap grows by its
    declared value once, and the session goes on.
    """

    def __init__(self, spec: AgentLimits | None, policy: Policy) -> None:
        self.spec = spec
        self._policy = policy
        self._caps: dict[LimitCap, float] = dict(spec.caps) if spec is not None else {}
        self._started = _now()
        self._turns = 0
        self._steps = 0
        self._tool_calls = 0
        self._input = 0
        self._output = 0
        self._cost = 0.0
        self._this_turn = ReportedUsage(0, 0, 0.0)
        self._turn_started = self._started
        self._cancelled = asyncio.Event()
        #: The limit that ended the current turn, if one did.
        self.tripped: LimitExceededError | None = None
        #: True once a limit ended the session (or a timed-out turn would not wind down).
        self.session_ended = False

    @property
    def cancelled(self) -> asyncio.Event:
        """Set when a wall-clock limit ends the turn: what is still running should stop."""
        return self._cancelled

    @property
    def cascade(self) -> ExternalCancellation:
        """This session's cancellation, to pass a sub-agent's turn as `run`'s `external` (§7.5)."""
        return ExternalCancellation(self._cancelled, self)

    @property
    def counters(self) -> Usage:
        return Usage(
            turns=self._turns,
            steps=self._steps,
            tool_calls=self._tool_calls,
            tokens=Tokens(self._input, self._output, self._input + self._output),
            cost_usd=self._cost,
            elapsed_ms=_now() - self._started,
        )

    def restore(self, counters: dict[str, Any]) -> None:
        """Continue from a stored session's counters (`usage_record`'s form): turns, tool calls, tokens and spend,
        so resuming does not reset a budget (§7.5). Wall-clock time starts again with the resumed session."""
        tokens = counters.get("tokens") or {}
        self._turns = int(counters.get("turns", 0))
        self._tool_calls = int(counters.get("toolCalls", 0))
        self._input = int(tokens.get("input", 0))
        self._output = int(tokens.get("output", 0))
        self._cost = float(counters.get("costUsd", 0.0))

    @property
    def needs_cost(self) -> bool:
        """Whether the adapter must report costs: the agent declares `budget_usd`."""
        return "budget_usd" in self._caps

    async def begin_turn(self) -> None:
        """Before a turn: refuse it when a session-wide limit is spent, then start its clock."""
        self.tripped = None
        self._cancelled = asyncio.Event()
        self._steps = 0
        self._this_turn = ReportedUsage(0, 0, 0.0)
        await self._check("timeout", lambda: _now() - self._started, reached=True)
        await self._check("max_turns", lambda: self._turns + 1)
        await self._spent()
        self._turns += 1
        self._turn_started = _now()

    async def step(self) -> None:
        if self.tripped is not None:
            raise self.tripped
        await self._check("max_steps", lambda: self._steps + 1)
        await self._spent()
        self._steps += 1

    def usage(self, reported: ReportedUsage) -> None:
        self._add(reported)
        this = self._this_turn
        self._this_turn = ReportedUsage(
            (this.input_tokens or 0) + (reported.input_tokens or 0),
            (this.output_tokens or 0) + (reported.output_tokens or 0),
            (this.cost_usd or 0) + (reported.cost_usd or 0),
        )

    def add_spend(self, usage: Usage) -> None:
        """What a sub-agent spent, counted against this session (tokens and cost, §7.5)."""
        self._add(ReportedUsage(usage.tokens.input, usage.tokens.output, usage.cost_usd))

    def settle_turn(self, totals: ReportedUsage) -> None:
        """A turn's own totals: whatever its per-call reports did not already count."""
        this = self._this_turn
        self._add(
            ReportedUsage(
                max(0, (totals.input_tokens or 0) - (this.input_tokens or 0)),
                max(0, (totals.output_tokens or 0) - (this.output_tokens or 0)),
                max(0.0, (totals.cost_usd or 0) - (this.cost_usd or 0)),
            )
        )

    async def tool_call(self) -> str | None:
        """Before a tool call runs: the reason it is refused, or None. Counted whether or not a guard later denies it."""
        if self.tripped is not None:
            return str(self.tripped)
        try:
            await self._check("max_tool_calls", lambda: self._tool_calls + 1, ends_turn=False)
        except LimitExceededError as error:
            return str(error)
        self._tool_calls += 1
        return None

    async def run(
        self, work: Callable[[], Awaitable[T]], external: asyncio.Event | ExternalCancellation | None = None
    ) -> T:
        """Run a turn under the wall-clock limits.

        When one trips (and `on_limit` does not extend it) the task running the turn is
        cancelled and the turn ends with that limit. A turn that does not wind down within a
        grace period ends the session. `external`, when given and already set or set while
        the turn runs, also cancels the task. When it is an `ExternalCancellation` whose
        `reason` is set (a calling session's own wall clock tripped), this turn ends with
        that same limit; a bare `asyncio.Event` (a host's own cancellation) just cancels the
        task, re-raising `CancelledError` without marking this session's limits tripped.
        """
        event = external.event if isinstance(external, ExternalCancellation) else external
        if self._next_deadline() is None and event is None:
            # No wall clock to watch: the turn runs in the caller's task, as it would without limits.
            return await work()
        task: asyncio.Future[T] = asyncio.ensure_future(work())
        stop = asyncio.ensure_future(event.wait()) if event is not None else None
        try:
            while True:
                deadline = self._next_deadline()
                waiting = {task} | ({stop} if stop is not None else set())
                done, _ = await asyncio.wait(
                    waiting,
                    timeout=None if deadline is None else max(0.0, deadline[1] - _now()) / 1000,
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if task in done:
                    return task.result()
                if stop is not None and stop in done:
                    self._cancelled.set()
                    task.cancel()
                    reason = external.reason if isinstance(external, ExternalCancellation) else None
                    done, _ = await asyncio.wait({task}, timeout=GRACE_S)
                    if reason is None:
                        raise asyncio.CancelledError()
                    if not done:
                        self.session_ended = True
                    self.tripped = reason
                    raise reason
                assert deadline is not None
                limit = deadline[0]
                since = self._started if limit == "timeout" else self._turn_started
                try:
                    await self._check(limit, lambda since=since: _now() - since, reached=True)
                except LimitExceededError:
                    self._cancelled.set()
                    task.cancel()
                    done, _ = await asyncio.wait({task}, timeout=GRACE_S)
                    if not done:
                        self.session_ended = True
                    elif not task.cancelled():
                        task.exception()  # retrieved: the limit is what the turn ends with
                    raise
        finally:
            if not task.done():
                task.cancel()
            if stop is not None and not stop.done():
                stop.cancel()

    async def cancellable(self, work: Awaitable[T]) -> T:
        """Await `work` (a tool call), cancelling it when a limit ends the turn."""
        if self._cancelled.is_set() and self.tripped is not None:
            raise self.tripped
        if self._next_deadline() is None:
            return await work
        task = asyncio.ensure_future(work)
        stop = asyncio.ensure_future(self._cancelled.wait())
        try:
            await asyncio.wait({task, stop}, return_when=asyncio.FIRST_COMPLETED)
        finally:
            stop.cancel()
            if not task.done():
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await task
        if task.cancelled() and self.tripped is not None:
            raise self.tripped
        return task.result()

    def _add(self, reported: ReportedUsage) -> None:
        self._input += reported.input_tokens or 0
        self._output += reported.output_tokens or 0
        self._cost += reported.cost_usd or 0

    async def _spent(self) -> None:
        """Tokens and spend are checked before work starts: a session that has spent its cap does no more."""
        await self._check("tokens.input", lambda: self._input, reached=True)
        await self._check("tokens.output", lambda: self._output, reached=True)
        await self._check("tokens.total", lambda: self._input + self._output, reached=True)
        await self._check("budget_usd", lambda: self._cost, reached=True)

    def _deadline(self, limit: Literal["timeout", "turn_timeout"]) -> float | None:
        cap = self._caps.get(limit)
        if cap is None:
            return None
        return (self._started if limit == "timeout" else self._turn_started) + cap

    def _next_deadline(self) -> tuple[Literal["timeout", "turn_timeout"], float] | None:
        session = self._deadline("timeout")
        turn = self._deadline("turn_timeout")
        if session is None and turn is None:
            return None
        if turn is None or (session is not None and session <= turn):
            assert session is not None
            return ("timeout", session)
        return ("turn_timeout", turn)

    async def _check(
        self, limit: LimitCap, used: Callable[[], float], *, reached: bool = False, ends_turn: bool = True
    ) -> None:
        """Trip `limit` when `used` passes its cap (or reaches it, for spend and time), unless an `on_limit` guard extends it.

        A trip that ends the turn is remembered; `timeout` and `on_exceeded: end_session` end the session too.
        """
        while True:
            cap = self._caps.get(limit)
            if cap is None:
                return
            value = used()
            if (value < cap) if reached else (value <= cap):
                return
            if not await self._extend(limit, cap, value):
                break
        error = LimitExceededError(limit, self.counters)
        if not ends_turn:
            raise error
        self.tripped = error
        if limit == "timeout" or (self.spec is not None and self.spec.on_exceeded == "end_session"):
            self.session_ended = True
        raise error

    async def _extend(self, limit: LimitCap, cap: float, used: float) -> bool:
        decision = await self._policy.evaluate(
            "on_limit", {"limit": limit, "cap": cap, "used": used, "counters": self.counters}
        )
        if not self._policy.guarded("on_limit") or decision.verdict != "allow":
            return False
        declared = self.spec.caps.get(limit, cap) if self.spec is not None else cap
        self._caps[limit] = cap + declared
        return True
