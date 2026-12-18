"""One agent session: turns pass through the limits, before_turn, the harness, before_response and after_turn."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Any, Literal

from agentspec import LimitCap

from .adapter import HarnessSession, HarnessTurn, TokenUsage
from .errors import SessionDeniedError
from .fallback import ModelError, ModelErrorClass, ModelFallback, ModelSwitch
from .limits import LimitExceededError, ReportedUsage, SessionMeter, Usage
from .policy import Decision, Policy


@dataclass(frozen=True, slots=True)
class TurnResult:
    """What one turn came to.

    `ok`; `denied` when a before_turn guard denied the input; `withheld` when a
    before_response guard withheld the response; `limit-exceeded` when a limit ended the turn
    (§7.5, `reason` is `limit-exceeded: <limit>`); `failed` when the model failed and
    fallback (§5.4) could not recover.
    """

    status: Literal["ok", "denied", "withheld", "limit-exceeded", "failed"]
    text: str | None = None
    event: str | None = None
    reason: str | None = None
    #: True once an after_turn guard has denied, or a limit ended the session: no further turns run.
    ended: bool = False
    #: What the turn cost, when the harness reports it (`ok` turns only).
    cost_usd: float | None = None
    #: The model and tokens the turn used, when the harness reports them (`ok` turns only). Telemetry and run tracking read it.
    usage: TokenUsage | None = None
    #: The session's counters after the turn (§7.5); not on `denied` turns, which never reach the harness.
    counters: Usage | None = None
    #: The model family that answered (§5.4), when the adapter reports it (`ok` turns only).
    model: str | None = None
    #: Model switches made during the turn, when there were any (`ok` and `failed` turns).
    switches: list[ModelSwitch] | None = None
    #: For `limit-exceeded`: the limit that tripped.
    limit: LimitCap | None = None
    #: For `failed`: the model error class.
    error: ModelErrorClass | None = None


@dataclass(frozen=True, slots=True)
class SessionModel:
    """The model family in use, and every switch so far (§5.4)."""

    family: str | None
    switches: list[ModelSwitch]


class AgentSession:
    """One session: turns pass through the limits, before_turn, the harness, before_response and after_turn."""

    def __init__(
        self, session_id: str, policy: Policy, harness: HarnessSession, meter: SessionMeter, fallback: ModelFallback
    ) -> None:
        self.id = session_id
        self.policy = policy
        self._harness = harness
        self._meter = meter
        self._fallback = fallback
        self._ended: Literal["denied", "limit-exceeded"] | None = None
        self._closed = False

    @property
    def ended(self) -> bool:
        """True once an after_turn guard has denied, or a limit ended the session: no further turns run."""
        return self._ended is not None

    @property
    def counters(self) -> Usage:
        """The session's counters (§7.5)."""
        return self._meter.counters

    @property
    def model(self) -> SessionModel:
        """The model family in use, and every switch so far (§5.4)."""
        return SessionModel(self._fallback.current, list(self._fallback.switches))

    async def turn(self, text: str, *, cancelled: asyncio.Event | None = None) -> TurnResult:
        if self._ended is not None or self._closed:
            raise SessionDeniedError("after_turn", "the session has ended")
        try:
            await self._meter.begin_turn()
        except LimitExceededError as error:
            return self._limited(error)
        self._fallback.begin_turn()
        before = await self.policy.evaluate("before_turn", {"input": text})
        if before.verdict == "deny":
            return TurnResult("denied", event="before_turn", reason=before.reason or "denied")

        try:
            sent = await self._meter.run(lambda: self._harness.send(text), cancelled)
        except Exception as error:
            if self._meter.tripped is not None:
                return self._limited(self._meter.tripped)
            if isinstance(error, LimitExceededError):
                return self._limited(error)
            if isinstance(error, ModelError):
                return self._failed(error)
            raise
        # A harness that swallowed a limit's error still ends the turn with it.
        if self._meter.tripped is not None:
            return self._limited(self._meter.tripped)
        turn = sent if isinstance(sent, HarnessTurn) else HarnessTurn(sent)
        used = turn.usage or TokenUsage()
        self._meter.settle_turn(ReportedUsage(used.input_tokens, used.output_tokens, turn.cost_usd))

        response = turn.text
        decision = await self.policy.evaluate("before_response", {"input": text, "response": response})
        spent: dict[str, Any] = {}
        if turn.cost_usd is not None:
            spent["cost_usd"] = turn.cost_usd
        if turn.usage is not None:
            spent["usage"] = turn.usage
        after = await self.policy.evaluate(
            "after_turn", {"input": text, "response": response if decision.verdict == "allow" else None, **spent}
        )
        if after.verdict == "deny":
            self._ended = "denied"
        if decision.verdict == "deny":
            return TurnResult(
                "withheld",
                event="before_response",
                reason=decision.reason or "withheld",
                ended=self.ended,
                counters=self._meter.counters,
                cost_usd=turn.cost_usd,
            )
        switches = self._fallback.turn_switches
        return TurnResult(
            "ok",
            text=response,
            ended=self.ended,
            cost_usd=turn.cost_usd,
            usage=turn.usage,
            counters=self._meter.counters,
            model=self._fallback.current,
            switches=switches or None,
        )

    def _limited(self, error: LimitExceededError) -> TurnResult:
        if self._meter.session_ended:
            self._ended = "limit-exceeded"
        return TurnResult("limit-exceeded", reason=str(error), ended=self.ended, counters=self._meter.counters, limit=error.limit)

    def _failed(self, error: ModelError) -> TurnResult:
        switches = self._fallback.turn_switches
        return TurnResult(
            "failed",
            reason=str(error),
            ended=self.ended,
            counters=self._meter.counters,
            switches=switches or None,
            error=error.error_class,
        )

    async def dispatch(
        self,
        event: str,
        data: dict[str, Any] | None = None,
        *,
        tool: str | None = None,
        mcp: str | None = None,
        skill: str | None = None,
    ) -> Decision:
        """Fire an extension-defined event. Returns the guards' decision."""
        return await self.policy.evaluate(event, data or {}, tool=tool, mcp=mcp, skill=skill)

    async def close(self) -> None:
        """Close the harness session and run `on_session_end`."""
        if self._closed:
            return
        self._closed = True
        await self._harness.close()
        await self.policy.evaluate("on_session_end", {"reason": self._ended or "closed", "counters": self._meter.counters})
