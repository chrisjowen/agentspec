"""One session's turns: before_turn, the harness, before_response and after_turn."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal

from .adapter import UNSET, HarnessSession, HarnessTurn, TokenUsage
from .errors import MediaError, SessionDeniedError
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
from .types import IoSpec
from .ui import UiEvent


@dataclass(frozen=True, slots=True)
class TurnResult:
    #: `ok`; `denied` when a before_turn guard denied the input; `withheld` when a before_response guard
    #: withheld the response (`event="before_response"`) or it had a part outside `io.output` (`event="io"`);
    #: `invalid` (event `output`, code `output-invalid`) when the answer did not match the declared output
    #: after every retry, so nothing of it is delivered.
    status: Literal["ok", "denied", "withheld", "invalid"]
    #: For `ok`: the response's text parts joined.
    text: str | None = None
    event: str | None = None
    reason: str | None = None
    #: True once an after_turn guard has denied: no further turns run.
    ended: bool = False
    #: What the turn cost, when the harness reports it (`ok` and `invalid` turns).
    cost_usd: float | None = None
    #: The model and tokens the turn used, when the harness reports them (`ok` turns only).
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


class AgentSession:
    """One session: turns pass through before_turn, the harness, before_response and after_turn."""

    def __init__(
        self,
        session_id: str,
        policy: Policy,
        harness: HarnessSession,
        output: SessionOutput | None = None,
        *,
        io: IoSpec | None = None,
        harness_id: str = "harness",
        fetch_media: MediaFetcher | None = None,
    ) -> None:
        """`output` is how the session produces its declared output; `io` is what turns are held to
        (default: text in, text out); `harness_id` names the adapter in errors."""
        self.id = session_id
        self.policy = policy
        self._harness = harness
        self._output = output
        self._answers = 0
        self._io = io or IoSpec()
        self._harness_id = harness_id
        self._fetch_media = fetch_media
        self._ended = False
        self._closed = False

    @property
    def ended(self) -> bool:
        """True once an after_turn guard has denied: no further turns run."""
        return self._ended

    async def turn(self, input: TurnInput) -> TurnResult:
        """Process one user turn (text, or message parts) through before_turn, the harness, before_response and after_turn.

        A part outside `io.input` raises MediaError before anything runs (agent/v1 §5.5).
        """
        if self._ended or self._closed:
            raise SessionDeniedError("after_turn", "the session has ended")
        where = "turn input (io.input)"
        parts = normalise_input(input)
        refused = check_parts(self._io.input, parts, where)
        if refused:
            raise MediaError(refused)
        text = text_of(parts)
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
        turn = harness_turn(await self._send_parts(parts) if file_parts(parts) else await self._harness.send(text))
        response_parts: list[Part] = list(turn.parts) if turn.parts is not None else [TextPart(turn.text)]
        outside = check_parts(self._io.output, response_parts, "response (io.output)")
        if outside:
            await self._after_turn(text, None, turn.cost_usd, turn.usage)
            return TurnResult("withheld", event="io", reason="; ".join(outside), ended=self._ended)

        shaped, cost, usage = Answer(text_of(response_parts)), turn.cost_usd, turn.usage
        if self._output is not None:
            produced = await produce(self._output, self._harness, turn)
            cost = produced.cost_usd
            if produced.errors:
                retries = self._output.spec.retries
                reason = f"the answer did not match the declared output after {retries + 1} attempt{'s' if retries else ''}: {'; '.join(produced.errors)}"
                return TurnResult("invalid", event="output", reason=reason, ended=self._ended, cost_usd=cost, usage=usage, code="output-invalid", errors=produced.errors)
            final_parts = produced.parts if produced.parts is not None else [TextPart(produced.text)]
            outside_final = check_parts(self._io.output, final_parts, "response (io.output)")
            if outside_final:
                await self._after_turn(text, None, cost, usage)
                return TurnResult("withheld", event="io", reason="; ".join(outside_final), ended=self._ended)
            self._answers += 1
            shaped = await answer(self._output.spec, produced, self.policy, text, f"{self.id}:ui:{self._answers}")
            # The declared output's text stands in for the text parts; any files the accepted turn carried stay.
            response_parts = [TextPart(shaped.text), *(p for p in final_parts if not isinstance(p, TextPart))]
        response = shaped.text
        extra: dict[str, Any] = {}
        if shaped.output is not UNSET:
            extra["output"] = shaped.output
        if shaped.ui is not None:
            extra["ui"] = shaped.ui
        out_data, out_media = media_of(response_parts)
        decision = await self.policy.evaluate("before_response", {"input": text, "response": response, **extra, **out_data}, media=out_media)
        await self._after_turn(text, response if decision.verdict == "allow" else None, cost, usage)
        if decision.verdict == "deny":
            return TurnResult("withheld", event="before_response", reason=decision.reason or "withheld", ended=self._ended)
        return TurnResult(
            "ok",
            text=response,
            ended=self._ended,
            cost_usd=cost,
            usage=usage,
            output=shaped.output,
            ui=shaped.ui,
            ui_withheld=shaped.ui_withheld,
            parts=response_parts,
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
            self._ended = True

    async def _send_parts(self, parts: list[Part]) -> str | HarnessTurn:
        send_parts = getattr(self._harness, "send_parts", None)
        if send_parts is None:
            raise MediaError([f"{self._harness_id}: this harness session cannot take file parts (no send_parts)"])
        return await send_parts(parts)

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
        await self.policy.evaluate("on_session_end", {"reason": "denied" if self._ended else "closed"})
