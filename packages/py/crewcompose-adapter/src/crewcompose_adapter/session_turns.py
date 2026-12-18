"""How a session keeps its turns and reaches its memories: the session store, filled-secret redaction, recall."""

from __future__ import annotations

import inspect
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING

from .adapter import SessionPlan
from .limits import Usage, usage_record
from .media import Part, TextPart
from .memory.sources import SessionSources
from .sessions.recorder import TurnRecorder, redact_secrets
from .sessions.types import SessionStore, TurnRecord

if TYPE_CHECKING:
    from .session import TurnResult

#: The host's own redaction of a turn before it is stored.
Redactor = Callable[[TurnRecord], "TurnRecord | Awaitable[TurnRecord]"]


@dataclass(slots=True)
class SessionRuntime:
    """How a session keeps its turns and reaches its memories: everything but the harness, the policy and the limits."""

    store: SessionStore
    sources: SessionSources
    recorder: TurnRecorder
    #: Filled secret values (value → name), kept out of stored turns.
    filled: dict[str, str]
    #: The generation the store's `create` (or `load`, when resumed) returned for this session:
    #: append_turn is refused once a delete and re-create under the same id gives it a new one.
    generation: str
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
        self._generation = runtime.generation
        self._runtime = runtime
        self._turns = runtime.turns

    async def append(self, at: str, text: str, result: TurnResult, counters: Usage | None = None) -> None:
        """Append a finished turn, with what it recorded, the memories it wrote and the session's counters after it
        (so a resumed session keeps its budget, §7.5). A store failure fails the turn.

        `text` is the turn's text parts joined: file parts are not stored. A turn a guard denied or a limit
        refused is stored like any other, with its reason.
        """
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
        # A withheld or invalid response was still paid for; a denied or limit-refused turn never reached the harness.
        if result.status != "denied" and result.cost_usd is not None:
            turn["costUsd"] = result.cost_usd
        after = counters if counters is not None else result.counters
        if after is not None:
            turn["counters"] = usage_record(after)
        turn = redact_secrets(turn, runtime.filled)
        if runtime.redact is not None:
            redacted = runtime.redact(turn)
            turn = await redacted if inspect.isawaitable(redacted) else redacted
        await runtime.store.append_turn(self._id, self._generation, turn)
        self._turns += 1


@dataclass(slots=True)
class NativeSession:
    """A session a harness runs itself, as a native sub-agent of another session.

    `plan` is what the harness is given; `start` stores the session once its `on_session_start` allows it.
    """

    plan: SessionPlan
    start: Callable[[], Awaitable[TurnStore]]


def with_recall(parts: list[Part], text: str, prompt: str) -> list[Part]:
    """A turn's parts with what recall put ahead of its text (`prompt` is `text` with the sections prepended).

    The sections join the first text part, or lead as a text part of their own; file parts are kept in place.
    """
    if prompt == text:
        return parts
    sections = prompt[: len(prompt) - len(text)] if text and prompt.endswith(text) else prompt
    first = next((i for i, p in enumerate(parts) if isinstance(p, TextPart)), None)
    if first is None:
        return [TextPart(sections.rstrip("\n")), *parts]
    head = parts[first]
    assert isinstance(head, TextPart)
    return [*parts[:first], TextPart(sections + head.text), *parts[first + 1 :]]
