"""One running agent session: each turn through the limits, the agent/v1 events, recall, the harness, and the session store."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any, Literal, TypeVar

from crewcompose import LimitCap

from .adapter import UNSET, HarnessSession, HarnessTurn, TokenUsage
from .clock import iso, utc_now
from .errors import MediaError, SessionDeniedError
from .fallback import ModelError, ModelErrorClass, ModelFallback, ModelSwitch
from .limits import ExternalCancellation, LimitExceededError, ReportedUsage, SessionMeter, Usage
from .media import (
    MediaFetcher,
    Part,
    TextPart,
    TurnInput,
    check_parts,
    fetch_parts,
    file_parts,
    media_of,
    normalise_input,
    text_of,
)
from .output import Answer, SessionOutput, answer, harness_turn, produce
from .policy import Decision, Policy
from .session_turns import NativeSession as NativeSession
from .session_turns import Redactor as Redactor
from .session_turns import SessionRuntime, TurnStore, with_recall
from .types import IoSpec
from .ui import UiEvent

T = TypeVar("T")
Cancellation = asyncio.Event | ExternalCancellation | None


@dataclass(frozen=True, slots=True)
class TurnResult:
    """What one turn came to.

    `ok`; `denied` when a before_turn guard denied the input; `withheld` when a before_response
    guard withheld the response (`event="before_response"`) or it had a part outside `io.output`
    (`event="io"`); `invalid` (event `output`, code `output-invalid`) when the answer did not match
    the declared output after every retry, so nothing of it is delivered; `limit-exceeded` when a
    limit ended the turn (§7.5, `reason` is `limit-exceeded: <limit>`); `failed` when the model
    failed and fallback (§5.6) could not recover.
    """

    status: Literal["ok", "denied", "withheld", "invalid", "limit-exceeded", "failed"]
    #: For `ok`: the response's text parts joined.
    text: str | None = None
    event: str | None = None
    reason: str | None = None
    #: True once an after_turn guard has denied, or a limit ended the session: no further turns run.
    ended: bool = False
    #: What the turn cost, when the harness reports it (`ok`, `withheld` and `invalid` turns: a withheld or invalid answer was still paid for).
    cost_usd: float | None = None
    #: The model and tokens the turn used, when the harness reports them (`ok`, `withheld` and `invalid` turns). Telemetry and run tracking read it.
    usage: TokenUsage | None = None
    #: The answer's validated value, for an agent that declares an `output` (§5.4): typed JSON, or a ui@1 component tree.
    #: `UNSET` (the default) when the turn has no output at all; `None` is a legitimate JSON `null`.
    output: Any = UNSET
    #: For kind ui: the tree as the `ui` stream event, next to its text fallback.
    ui: UiEvent | None = None
    #: For kind ui: why an `after_ui` guard withheld the tree; `text` carries the fallback instead.
    ui_withheld: str | None = None
    #: `output-invalid` for an `invalid` turn.
    code: str | None = None
    #: For an `invalid` turn: why the last answer did not match the declared output.
    errors: list[str] | None = None
    #: For `ok`: the whole response as message parts, in order (§5.5).
    parts: list[Part] | None = None
    #: The session's counters after the turn (§7.5); not on `denied` turns, which never reach the harness.
    counters: Usage | None = None
    #: The model family that answered (§5.6), when the adapter reports it (`ok` turns only).
    model: str | None = None
    #: Model switches made during the turn, when there were any (`ok` and `failed` turns).
    switches: list[ModelSwitch] | None = None
    #: For `limit-exceeded`: the limit that tripped.
    limit: LimitCap | None = None
    #: For `failed`: the model error class.
    error: ModelErrorClass | None = None


@dataclass(frozen=True, slots=True)
class SessionModel:
    """The model family in use, and every switch so far (§5.6)."""

    family: str | None
    switches: list[ModelSwitch]


class _Ended(Exception):
    """Harness work a limit or an unrecovered model failure ended: the turn's result."""

    def __init__(self, result: TurnResult) -> None:
        super().__init__(result.reason)
        self.result = result


class AgentSession:
    """One session: turns pass through the limits, before_turn, automatic recall, the harness, the declared
    output, before_response and after_turn, and each finished turn is stored."""

    def __init__(
        self,
        session_id: str,
        policy: Policy,
        harness: HarnessSession,
        meter: SessionMeter,
        fallback: ModelFallback,
        runtime: SessionRuntime | None = None,
        output: SessionOutput | None = None,
        *,
        io: IoSpec | None = None,
        harness_id: str = "harness",
        fetch_media: MediaFetcher | None = None,
    ) -> None:
        """`runtime` is where turns are stored and memories reached; `output` is how the session produces its
        declared output; `io` is what turns are held to (default: text in, text out); `harness_id` names the
        adapter in errors."""
        self.id = session_id
        self.policy = policy
        self._harness = harness
        self._meter = meter
        self._fallback = fallback
        self._runtime = runtime
        self._output = output
        self._io = io or IoSpec()
        self._harness_id = harness_id
        self._fetch_media = fetch_media
        self._store = TurnStore(session_id, runtime) if runtime is not None else None
        self._ended: Literal["denied", "limit-exceeded"] | None = None
        self._closed = False
        self._answers = 0

    @property
    def ended(self) -> bool:
        """True once an after_turn guard has denied, or a limit ended the session: no further turns run."""
        return self._ended is not None

    @property
    def resumed(self) -> bool:
        """Whether this session was resumed from its store rather than started."""
        return self._runtime.resumed if self._runtime is not None else False

    @property
    def counters(self) -> Usage:
        """The session's counters (§7.5)."""
        return self._meter.counters

    @property
    def model(self) -> SessionModel:
        """The model family in use, and every switch so far (§5.6)."""
        return SessionModel(self._fallback.current, list(self._fallback.switches))

    async def turn(self, input: TurnInput, *, cancelled: Cancellation = None) -> TurnResult:
        """Process one user turn (text, or message parts) through the limits, before_turn, the harness,
        before_response and after_turn, then `write: auto` memories, and store the turn.

        A part outside `io.input` raises MediaError before anything runs (agent/v1 §5.5).
        """
        if self._ended is not None or self._closed:
            raise SessionDeniedError("after_turn", "the session has ended")
        parts = normalise_input(input)
        refused = check_parts(self._io.input, parts, "turn input (io.input)")
        if refused:
            raise MediaError(refused)
        text, at = text_of(parts), iso(utc_now())
        try:
            await self._meter.begin_turn()
        except LimitExceededError as error:
            # Refused before it began, and stored like a denied turn.
            return await self._stored(at, text, self._limited(error))
        self._fallback.begin_turn()
        try:
            result = await self._turn(parts, text, cancelled)
        except _Ended as ended:
            result = ended.result
        return await self._stored(at, text, result)

    async def _turn(self, parts: list[Part], text: str, cancelled: Cancellation) -> TurnResult:
        where = "turn input (io.input)"
        sent_data, sent_media = media_of(parts)
        before = await self.policy.evaluate("before_turn", {"input": text, **sent_data}, media=sent_media)
        if before.verdict == "deny":
            return TurnResult("denied", event="before_turn", reason=before.reason or "denied")
        # URL parts are fetched only now, after the guards have seen them, and checked again.
        fetched = await fetch_parts(parts, self._fetch_media, where)
        if fetched is not parts:
            oversized = check_parts(self._io.input, fetched, where)
            if oversized:
                raise MediaError(oversized)
            parts = fetched
        sources = self._runtime.sources if self._runtime is not None else None
        # What automatic recall finds, and any `write: auto` fact a guard refused last turn, arrive ahead of the input.
        prompt = await sources.augment(text) if sources is not None else text
        sent = parts

        async def send() -> HarnessTurn:
            return harness_turn(
                await self._send_parts(with_recall(sent, text, prompt))
                if file_parts(sent)
                else await self._harness.send(prompt)
            )

        turn = await self._run(send, cancelled)
        response_parts: list[Part] = list(turn.parts) if turn.parts is not None else [TextPart(turn.text)]
        cost, usage = turn.cost_usd, turn.usage
        outside = check_parts(self._io.output, response_parts, "response (io.output)")
        if outside:
            return await self._withheld_io(text, outside, cost, usage)

        shaped = Answer(text_of(response_parts))
        if self._output is not None:
            output = self._output
            # The declared output's retries (§5.4) run under the same wall-clock limits as the turn.
            produced = await self._run(lambda: produce(output, self._harness, turn), cancelled)
            cost = produced.cost_usd
            if produced.errors:
                self._settle(cost, usage)
                retries = output.spec.retries
                reason = f"the answer did not match the declared output after {retries + 1} attempt{'s' if retries else ''}: {'; '.join(produced.errors)}"
                return TurnResult(
                    "invalid",
                    event="output",
                    reason=reason,
                    ended=self.ended,
                    cost_usd=cost,
                    usage=usage,
                    code="output-invalid",
                    errors=produced.errors,
                    counters=self._meter.counters,
                )
            final_parts = produced.parts if produced.parts is not None else [TextPart(produced.text)]
            outside_final = check_parts(self._io.output, final_parts, "response (io.output)")
            if outside_final:
                return await self._withheld_io(text, outside_final, cost, usage)
            self._answers += 1
            shaped = await answer(output.spec, produced, self.policy, text, f"{self.id}:ui:{self._answers}")
            # The declared output's text stands in for the text parts; any files the accepted turn carried stay.
            response_parts = [TextPart(shaped.text), *(p for p in final_parts if not isinstance(p, TextPart))]
        self._settle(cost, usage)
        response = shaped.text
        extra: dict[str, Any] = {}
        if shaped.output is not UNSET:
            extra["output"] = shaped.output
        if shaped.ui is not None:
            extra["ui"] = shaped.ui
        out_data, out_media = media_of(response_parts)
        decision = await self.policy.evaluate(
            "before_response", {"input": text, "response": response, **extra, **out_data}, media=out_media
        )
        await self._after_turn(text, response if decision.verdict == "allow" else None, cost, usage)
        if decision.verdict == "deny":
            reason = decision.reason or "withheld"
            return TurnResult(
                "withheld",
                event="before_response",
                reason=reason,
                ended=self.ended,
                cost_usd=cost,
                usage=usage,
                counters=self._meter.counters,
            )
        if sources is not None:
            await sources.extract(text, response)
        switches = self._fallback.turn_switches
        return TurnResult(
            "ok",
            text=response,
            ended=self.ended,
            cost_usd=cost,
            usage=usage,
            output=shaped.output,
            ui=shaped.ui,
            ui_withheld=shaped.ui_withheld,
            parts=response_parts,
            counters=self._meter.counters,
            model=self._fallback.current,
            switches=switches or None,
        )

    async def _run(self, work: Callable[[], Awaitable[T]], cancelled: Cancellation) -> T:
        """Run harness work under the wall-clock limits; a tripped limit or an unrecovered model failure ends the turn."""
        try:
            value = await self._meter.run(work, cancelled)
        except Exception as error:
            if self._meter.tripped is not None:
                raise _Ended(self._limited(self._meter.tripped)) from error
            if isinstance(error, LimitExceededError):
                raise _Ended(self._limited(error)) from error
            if isinstance(error, ModelError):
                raise _Ended(self._failed(error)) from error
            raise
        # A harness that swallowed a limit's error still ends the turn with it.
        if self._meter.tripped is not None:
            raise _Ended(self._limited(self._meter.tripped))
        return value

    def _settle(self, cost_usd: float | None, usage: TokenUsage | None) -> None:
        """Count what the turn's calls reported that per-call reports did not already."""
        used = usage or TokenUsage()
        self._meter.settle_turn(ReportedUsage(used.input_tokens, used.output_tokens, cost_usd))

    async def _withheld_io(
        self, text: str, outside: list[str], cost_usd: float | None, usage: TokenUsage | None
    ) -> TurnResult:
        """A response with a part outside `io.output`: withheld, after_turn told there was no response."""
        self._settle(cost_usd, usage)
        await self._after_turn(text, None, cost_usd, usage)
        reason = "; ".join(outside)
        return TurnResult(
            "withheld",
            event="io",
            reason=reason,
            ended=self.ended,
            cost_usd=cost_usd,
            usage=usage,
            counters=self._meter.counters,
        )

    async def _after_turn(
        self, text: str, response: str | None, cost_usd: float | None = None, usage: TokenUsage | None = None
    ) -> None:
        spent: dict[str, Any] = {}
        if cost_usd is not None:
            spent["cost_usd"] = cost_usd
        if usage is not None:
            spent["usage"] = usage
        after = await self.policy.evaluate("after_turn", {"input": text, "response": response, **spent})
        if after.verdict == "deny":
            self._ended = "denied"

    async def _send_parts(self, parts: list[Part]) -> str | HarnessTurn:
        send_parts = getattr(self._harness, "send_parts", None)
        if send_parts is None:
            raise MediaError([f"{self._harness_id}: this harness session cannot take file parts (no send_parts)"])
        return await send_parts(parts)

    def _limited(self, error: LimitExceededError) -> TurnResult:
        if self._meter.session_ended:
            self._ended = "limit-exceeded"
        return TurnResult(
            "limit-exceeded", reason=str(error), ended=self.ended, counters=self._meter.counters, limit=error.limit
        )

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
        memory: str | None = None,
        knowledge: str | None = None,
    ) -> Decision:
        """Fire an extension-defined event (the runtime cannot know when those happen). Returns the guards' decision."""
        return await self.policy.evaluate(
            event, data or {}, tool=tool, mcp=mcp, skill=skill, memory=memory, knowledge=knowledge
        )

    async def close(self) -> None:
        """Close the harness session and run `on_session_end`. The stored session stays resumable unless it ended."""
        if self._closed:
            return
        self._closed = True
        await self._harness.close()
        await self.policy.evaluate(
            "on_session_end",
            {"reason": self._ended or "closed", "counters": self._meter.counters, "resumed": self.resumed},
        )

    async def _stored(self, at: str, text: str, result: TurnResult) -> TurnResult:
        if self._store is not None:
            await self._store.append(at, text, result, self._meter.counters)
        return result
