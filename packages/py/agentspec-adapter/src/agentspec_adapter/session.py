"""One running agent session: each turn through the agent/v1 events, recall, the harness, and the session store."""

from __future__ import annotations

import inspect
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any, Literal

from .adapter import UNSET, HarnessSession, SessionPlan, TokenUsage
from .clock import iso, utc_now
from .errors import SessionDeniedError
from .memory.sources import SessionSources
from .output import Answer, SessionOutput, answer, harness_turn, produce
from .policy import Decision, Policy
from .sessions.recorder import TurnRecorder, redact_secrets
from .sessions.types import SessionStore, TurnRecord
from .ui import UiEvent


@dataclass(frozen=True, slots=True)
class TurnResult:
    #: `ok`; `denied` when a before_turn guard denied the input; `withheld` when a before_response guard withheld
    #: the response; `invalid` (event `output`, code `output-invalid`) when the answer did not match the declared
    #: output after every retry, so nothing of it is delivered.
    status: Literal["ok", "denied", "withheld", "invalid"]
    text: str | None = None
    event: str | None = None
    reason: str | None = None
    #: True once an after_turn guard has denied: no further turns run.
    ended: bool = False
    #: What the turn cost, when the harness reports it (`ok`, `withheld` and `invalid` turns: a withheld or invalid answer was still paid for).
    cost_usd: float | None = None
    #: The model and tokens the turn used, when the harness reports them (`ok`, `withheld` and `invalid` turns).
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


#: The host's own redaction of a turn before it is stored.
Redactor = Callable[[TurnRecord], "TurnRecord | Awaitable[TurnRecord]"]


@dataclass(slots=True)
class SessionRuntime:
    """How a session keeps its turns and reaches its memories: everything but the harness and the policy."""

    store: SessionStore
    sources: SessionSources
    recorder: TurnRecorder
    #: Filled secret values (value → name), kept out of stored turns.
    filled: dict[str, str]
    #: The host's own redaction, applied after secrets are replaced.
    redact: Redactor | None = None
    #: How many turns are already stored (a resumed session continues after them).
    turns: int = 0
    #: Whether the session was resumed from its store.
    resumed: bool = False


class TurnStore:
    """Where one session's finished turns go: its store, filled secrets replaced by their placeholders and the host's redaction applied."""

    def __init__(self, session_id: str, runtime: SessionRuntime) -> None:
        self._id = session_id
        self._runtime = runtime
        self._turns = runtime.turns

    async def append(self, at: str, text: str, result: TurnResult) -> None:
        """Append a finished turn, with what it recorded and the memories it wrote. A store failure fails the turn."""
        runtime = self._runtime
        tool_calls, events = runtime.recorder.take()
        turn: TurnRecord = {
            "version": 1,
            "index": self._turns,
            "at": at,
            "input": text,
            "status": result.status,
            "ended": result.ended,
            "toolCalls": tool_calls,
            "events": events,
        }
        if result.status == "ok":
            turn["output"] = result.text or ""
        else:
            turn["reason"] = result.reason or ""
        written = runtime.sources.drain_writes()
        if written:
            turn["memoryWrites"] = written
        # A withheld response was still paid for; a denied turn never reached the harness.
        if result.status != "denied" and result.cost_usd is not None:
            turn["costUsd"] = result.cost_usd
        turn = redact_secrets(turn, runtime.filled)
        if runtime.redact is not None:
            redacted = runtime.redact(turn)
            turn = await redacted if inspect.isawaitable(redacted) else redacted
        await runtime.store.append_turn(self._id, turn)
        self._turns += 1


@dataclass(slots=True)
class NativeSession:
    """A session a harness runs itself, as a native sub-agent of another session.

    `plan` is what the harness is given; `start` stores the session once its `on_session_start` allows it.
    """

    plan: SessionPlan
    start: Callable[[], Awaitable[TurnStore]]


class AgentSession:
    """One session: turns pass through before_turn, automatic recall, the harness, the declared output, before_response and after_turn."""

    def __init__(
        self, session_id: str, policy: Policy, harness: HarnessSession, runtime: SessionRuntime | None = None, output: SessionOutput | None = None
    ) -> None:
        self.id = session_id
        self.policy = policy
        self._harness = harness
        self._runtime = runtime
        self._output = output
        self._store = TurnStore(session_id, runtime) if runtime is not None else None
        self._ended = False
        self._closed = False
        self._answers = 0

    @property
    def ended(self) -> bool:
        """True once an after_turn guard has denied: no further turns run."""
        return self._ended

    @property
    def resumed(self) -> bool:
        """Whether this session was resumed from its store rather than started."""
        return self._runtime.resumed if self._runtime is not None else False

    async def turn(self, text: str) -> TurnResult:
        """Process one user turn, then `write: auto` memories, and store the turn."""
        if self._ended or self._closed:
            raise SessionDeniedError("after_turn", "the session has ended")
        at = iso(utc_now())
        before = await self.policy.evaluate("before_turn", {"input": text})
        if before.verdict == "deny":
            return await self._stored(at, text, TurnResult("denied", event="before_turn", reason=before.reason or "denied"))
        sources = self._runtime.sources if self._runtime is not None else None
        # What automatic recall finds, and any `write: auto` fact a guard refused last turn, arrive ahead of the input.
        prompt = await sources.augment(text) if sources is not None else text
        turn = harness_turn(await self._harness.send(prompt))
        shaped, cost, usage = Answer(turn.text), turn.cost_usd, turn.usage
        if self._output is not None:
            produced = await produce(self._output, self._harness, turn)
            cost = produced.cost_usd
            if produced.errors:
                retries = self._output.spec.retries
                reason = f"the answer did not match the declared output after {retries + 1} attempt{'s' if retries else ''}: {'; '.join(produced.errors)}"
                invalid = TurnResult(
                    "invalid", event="output", reason=reason, ended=self._ended, cost_usd=cost, usage=usage, code="output-invalid", errors=produced.errors
                )
                return await self._stored(at, text, invalid)
            self._answers += 1
            shaped = await answer(self._output.spec, produced, self.policy, text, f"{self.id}:ui:{self._answers}")
        response = shaped.text
        extra: dict[str, Any] = {}
        if shaped.output is not UNSET:
            extra["output"] = shaped.output
        if shaped.ui is not None:
            extra["ui"] = shaped.ui
        spent: dict[str, Any] = {}
        if cost is not None:
            spent["cost_usd"] = cost
        if usage is not None:
            spent["usage"] = usage
        decision = await self.policy.evaluate("before_response", {"input": text, "response": response, **extra})
        after = await self.policy.evaluate(
            "after_turn", {"input": text, "response": response if decision.verdict == "allow" else None, **spent}
        )
        if after.verdict == "deny":
            self._ended = True
        if decision.verdict == "deny":
            withheld = TurnResult("withheld", event="before_response", reason=decision.reason or "withheld", ended=self._ended, cost_usd=cost, usage=usage)
            return await self._stored(at, text, withheld)
        if sources is not None:
            await sources.extract(text, response)
        ok = TurnResult(
            "ok", text=response, ended=self._ended, cost_usd=cost, usage=usage, output=shaped.output, ui=shaped.ui, ui_withheld=shaped.ui_withheld
        )
        return await self._stored(at, text, ok)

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
        return await self.policy.evaluate(event, data or {}, tool=tool, mcp=mcp, skill=skill, memory=memory, knowledge=knowledge)

    async def close(self) -> None:
        """Close the harness session and run `on_session_end`. The stored session stays resumable."""
        if self._closed:
            return
        self._closed = True
        await self._harness.close()
        await self.policy.evaluate("on_session_end", {"reason": "denied" if self._ended else "closed", "resumed": self.resumed})

    async def _stored(self, at: str, text: str, result: TurnResult) -> TurnResult:
        if self._store is not None:
            await self._store.append(at, text, result)
        return result
