"""Member sessions as patterns see them: local agents, remote agents, and native sub-agent delegates."""

from __future__ import annotations

from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal

from ..adapter import DelegationResult, GateDecision
from ..clock import iso, utc_now
from ..errors import MediaError
from ..output import UNSET, Produced, SessionOutput, answer, output_errors
from ..policy import Policy
from ..remote import RemoteConnection, RemoteReply
from ..runtime import AgentSession
from ..session import NativeSession, TurnResult, TurnStore
from .attachments import attachments_of, message_input
from .types import Envelope, MemberReply, SessionEvent

if TYPE_CHECKING:
    from .context import CrewContext


def message_refused(member: str, reply: MemberReply) -> str:
    """The text a sender is shown in place of a reply that did not come."""
    return f"[{member}: {'message denied' if reply.status == 'denied' else 'reply withheld'}: {reply.reason}]"


@dataclass
class Delegation:
    """The delegation gate of one native sub-agent: crew message guards, the delegate's turn events, the transcript."""

    context: CrewContext
    from_: str
    to: str
    delegate: NativeDelegate
    guard: Callable[[], str | None] | None
    _pending: Envelope | None = field(default=None, init=False)

    async def before(self, task: str) -> GateDecision:
        context = self.context
        limit = (self.guard() if self.guard is not None else None) or context._limit_reached()
        if limit:
            return GateDecision(False, message_refused(self.to, MemberReply("denied", reason=limit)))
        envelope = context._envelope(self.from_, self.to, task, visibility="private")
        context._run.messages += 1
        decision = await context._run.policy.evaluate(
            "before_message", {"message": envelope}, from_=envelope.from_, to=envelope.to
        )
        if decision.verdict == "deny":
            return GateDecision(
                False, message_refused(self.to, MemberReply("denied", reason=decision.reason or "denied"))
            )
        context._record(envelope)
        refused = await self.delegate.before(task)
        if refused is not None:
            return GateDecision(False, message_refused(self.to, refused))
        self._pending = envelope
        return GateDecision(True)

    async def after(self, task: str, result: str) -> DelegationResult:
        context = self.context
        envelope = self._pending or context._envelope(self.from_, self.to, task, visibility="private")
        self._pending = None
        reply = await context._replied(envelope, await self.delegate.after(task, result))
        if reply.status == "ok":
            return DelegationResult(True, reply.text)
        return DelegationResult(False, message_refused(self.to, reply), reply.reason)


class LocalMemberSession:
    """A local member: an agent session on its harness."""

    def __init__(self, member: str, session: AgentSession) -> None:
        self.member = member
        self._session = session

    async def send(self, message: Envelope) -> MemberReply:
        if self._session.ended:
            return MemberReply("denied", reason=f"{self.member}'s session has ended")
        try:
            result = await self._session.turn(message_input(message))
        except MediaError as error:
            # An attachment outside the member's io.input refuses the message, like a guard would.
            return MemberReply("denied", reason=str(error))
        if result.status == "ok":
            return MemberReply(
                "ok",
                text=result.text or "",
                cost_usd=result.cost_usd,
                output=result.output,
                ui=result.ui,
                attachments=attachments_of(result.parts),
            )
        if result.status == "invalid":
            # An answer that never matched the member's declared output is withheld like a denied response.
            return MemberReply("withheld", reason=f"{result.code}: {result.reason}")
        return MemberReply(result.status, reason=result.reason)

    async def stream(self, message: Envelope) -> AsyncIterator[SessionEvent]:
        for event in reply_events(await self.send(message)):
            yield event

    async def stop(self) -> None:
        await self._session.close()


def reply_events(reply: MemberReply) -> list[SessionEvent]:
    """The events that close a member's answer: its typed output and ui tree, when it has them, then the reply."""
    events: list[SessionEvent] = []
    if reply.status == "ok" and reply.output is not UNSET:
        events.append(SessionEvent("output", output=reply.output))
    if reply.status == "ok" and reply.ui is not None:
        events.append(SessionEvent("ui", ui=reply.ui))
    return [*events, SessionEvent("reply", reply=reply)]


def _remote_reply(reply: RemoteReply) -> MemberReply:
    return MemberReply("ok", text=reply.text, output=reply.output, attachments=attachments_of(reply.parts))


class RemoteMemberSession:
    """A remote member: one conversation (context) with the remote agent per run."""

    def __init__(self, member: str, connection: RemoteConnection) -> None:
        self.member = member
        self._connection = connection
        self._context_id: str | None = None

    async def send(self, message: Envelope) -> MemberReply:
        reply = await self._connection.send(message_input(message), context_id=self._context_id)
        if reply.context_id:
            self._context_id = reply.context_id
        return _remote_reply(reply)

    async def stream(self, message: Envelope) -> AsyncIterator[SessionEvent]:
        async for event in self._connection.stream(message_input(message), context_id=self._context_id):
            if event.type == "delta":
                yield SessionEvent("delta", text=event.text)
            elif event.reply is not None:
                if event.reply.context_id:
                    self._context_id = event.reply.context_id
                for closing in reply_events(_remote_reply(event.reply)):
                    yield closing

    async def stop(self) -> None:
        pass


class NativeDelegate:
    """A delegate the lead's harness runs as a native sub-agent.

    The harness runs the model; this runs the delegate's own session and turn events around each
    delegation, as an agent session would, and stores the session and each delegation as a turn in
    the delegate agent's session store, like a coordinated member's.
    """

    def __init__(self, name: str, session: NativeSession, output: SessionOutput | None = None) -> None:
        self._name = name
        self._session = session
        self._policy: Policy = session.plan.policy
        self._output = output
        self._state: Literal["new", "open", "refused", "ended"] = "new"
        self._turns: TurnStore | None = None
        #: When the delegation in flight began, for its stored turn.
        self._at = ""
        self._answers = 0

    async def before(self, task: str) -> MemberReply | None:
        if self._state == "new":
            start = await self._policy.evaluate("on_session_start", {"params": self._session.plan.params, "resumed": False})
            self._state = "refused" if start.verdict == "deny" else "open"
            if self._state == "refused":
                return MemberReply("denied", reason=f"on_session_start was denied{f': {start.reason}' if start.reason else ''}")
            self._turns = await self._session.start()
        if self._state != "open":
            return MemberReply("denied", reason=f"{self._name}'s session has ended")
        assert self._turns is not None
        self._at = iso(utc_now())
        before = await self._policy.evaluate("before_turn", {"input": task})
        if before.verdict != "deny":
            return None
        reason = before.reason or "denied"
        await self._turns.append(self._at, task, TurnResult("denied", event="before_turn", reason=reason))
        return MemberReply("denied", reason=reason)

    async def after(self, task: str, result: str) -> MemberReply:
        assert self._turns is not None
        text, output, ui = result, UNSET, None
        if self._output is not None:
            # The harness ran the delegate, so there is no retry: an answer that does not match its declared output is withheld.
            spec = self._output.spec
            value = self._output.slot.take()
            if value is UNSET:
                errors = ["no answer was given in the declared output"] if spec.require else []
            else:
                errors = output_errors(spec, value)
            if errors:
                reason = "; ".join(errors)
                invalid = TurnResult("invalid", event="output", reason=reason, code="output-invalid", errors=errors)
                await self._turns.append(self._at, task, invalid)
                return MemberReply("withheld", reason=f"output-invalid: {reason}")
            self._answers += 1
            shaped = await answer(
                spec, Produced(text, value, errors), self._policy, task, f"{self._name}:ui:{self._answers}"
            )
            text, output, ui = shaped.text, shaped.output, shaped.ui
        extra: dict[str, Any] = {}
        if output is not UNSET:
            extra["output"] = output
        if ui is not None:
            extra["ui"] = ui
        response = await self._policy.evaluate("before_response", {"input": task, "response": text, **extra})
        after = await self._policy.evaluate(
            "after_turn", {"input": task, "response": text if response.verdict == "allow" else None}
        )
        if after.verdict == "deny":
            self._state = "ended"
        ended = self._state == "ended"
        if response.verdict == "deny":
            reason = response.reason or "withheld"
            await self._turns.append(self._at, task, TurnResult("withheld", event="before_response", reason=reason, ended=ended))
            return MemberReply("withheld", reason=reason)
        await self._turns.append(self._at, task, TurnResult("ok", text=text, ended=ended, output=output, ui=ui))
        return MemberReply("ok", text=text, output=output, ui=ui)

    async def stop(self) -> None:
        if self._state in ("new", "refused"):
            return
        ended = self._state == "ended"
        self._state = "ended"
        await self._policy.evaluate("on_session_end", {"reason": "denied" if ended else "closed", "resumed": False})
