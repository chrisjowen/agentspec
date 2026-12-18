"""Stored sessions and the SessionStore interface.

Records are plain dicts with the same camelCase keys as the TypeScript runtime's, so a store
written by one language can be read by the other.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Literal, NotRequired, Protocol, TypeAlias, TypedDict

from ..memory.types import Identity


class SessionRecord(TypedDict):
    """A stored session: who it is for and what it ran, never its turns' contents. Version 1."""

    version: Literal[1]
    id: str
    #: An opaque token the store assigns at creation, distinct from any earlier session this id held.
    #: append_turn checks it, so a call made against a session that was deleted and recreated under
    #: the same id is refused rather than landing on the new one.
    generation: str
    #: The agent's name.
    agent: str
    #: Content hash of the agent file the session started with.
    agentHash: NotRequired[str]
    #: Hash of the lock the agent's references were held to, when there was one.
    lockHash: NotRequired[str]
    params: dict[str, Any]
    identity: NotRequired[Identity]
    #: The agent's `session.retention`, as written: advisory; a store or runtime MAY delete the session once it has passed.
    retention: NotRequired[str]
    createdAt: str
    #: The time of the last turn, or `createdAt`.
    updatedAt: str
    #: `ended` once an `after_turn` guard denied: the session cannot be resumed.
    status: Literal["active", "ended"]
    #: How many turns are stored.
    turns: int


class NewSession(TypedDict):
    """What `create` is given; the store fills in times, status and the turn count."""

    id: NotRequired[str]
    agent: str
    params: dict[str, Any]
    agentHash: NotRequired[str]
    lockHash: NotRequired[str]
    identity: NotRequired[Identity]
    retention: NotRequired[str]


class ToolCallRecord(TypedDict):
    """One tool call of a turn, as the agent's guards saw it."""

    tool: str
    mcp: NotRequired[str]
    args: dict[str, Any]
    #: `before_tool_call`'s decision; a denied call never ran.
    verdict: Literal["allow", "deny"]
    reason: NotRequired[str]
    #: The result, as the tool returned it (also when `after_tool_call` withheld it from the model).
    result: NotRequired[str]
    isError: NotRequired[bool]
    #: `after_tool_call`'s decision.
    resultVerdict: NotRequired[Literal["allow", "deny"]]


class EventRecord(TypedDict):
    """One guard decision taken during a turn."""

    event: str
    verdict: Literal["allow", "deny"]
    reason: NotRequired[str]
    #: The tool, memory or knowledge source the event was about.
    subject: NotRequired[str]


class TurnRecord(TypedDict):
    """One completed turn. Streamed deltas are not stored, only the finished turn. Version 1."""

    version: Literal[1]
    #: 0-based position in the session; `append_turn` is idempotent per index.
    index: int
    at: str
    #: The user's input as given (recalled memory and knowledge are not stored).
    input: str
    #: `invalid`: the answer did not match the agent's declared output (§5.4) after every retry; `limit-exceeded`: a limit
    #: refused or ended the turn (§7.5); `failed`: the model failed past fallback (§5.6). `reason` says why.
    status: Literal["ok", "denied", "withheld", "invalid", "limit-exceeded", "failed"]
    #: The response, when one was delivered.
    output: NotRequired[str]
    reason: NotRequired[str]
    #: True when an `after_turn` guard denied, or a limit ended the session: the session ended with this turn.
    ended: bool
    toolCalls: list[ToolCallRecord]
    events: list[EventRecord]
    #: Ids of memories written during the turn, for audit.
    memoryWrites: NotRequired[list[str]]
    #: What the turn cost, when the harness reported it (a withheld or invalid answer was still paid for).
    costUsd: NotRequired[float]
    #: The session's counters after the turn (§7.5): a resumed session continues from the last stored ones, so resuming does not reset a budget.
    counters: NotRequired[dict[str, Any]]


@dataclass(frozen=True, slots=True)
class StoredSession:
    """A session and its turns, in order."""

    session: SessionRecord
    turns: list[TurnRecord]

    def to_json(self) -> dict[str, Any]:
        return {"session": self.session, "turns": self.turns}


SessionStoreErrorCode: TypeAlias = Literal["not-found", "conflict", "corrupt"]


class SessionStoreError(Exception):
    """A store refused an operation: an unknown session, a turn out of order or a duplicate id, or unreadable data."""

    def __init__(self, code: SessionStoreErrorCode, message: str) -> None:
        super().__init__(message)
        self.code = code


class SessionStore(Protocol):
    """Where agent sessions are kept, so a conversation survives a restart and can be resumed on any harness.

    The runtime appends each finished turn; resuming replays them into a new harness session.
    Implement it over any backend; memory and file stores ship here.
    """

    #: Whether sessions survive a restart. An agent or crew with `session.durable: true` refuses a store that is not.
    durable: bool

    async def create(self, session: NewSession) -> SessionRecord:
        """Store a new session. An id that is already taken is a `conflict`."""
        ...

    async def append_turn(self, id: str, generation: str, turn: TurnRecord) -> None:
        """Append the next turn, atomically and in order: `turn["index"]` must equal the stored turn count.

        Appending an index that is already stored with the same content does nothing (a retry);
        with other content it is a `conflict`. An unknown session is `not-found`, and so is
        `generation` not matching the session currently stored under `id` (it was deleted and a
        new session created with the same id).
        """
        ...

    async def load(self, id: str) -> StoredSession | None: ...

    async def list(
        self, *, agent: str | None = None, before: str | None = None, limit: int | None = None
    ) -> list[SessionRecord]:
        """Sessions, most recently updated first: of one agent, last updated before an ISO 8601 time, at most `limit`."""
        ...

    async def delete(self, id: str) -> None:
        """Delete a session and its turns for good. Deleting an unknown id does nothing."""
        ...


def dumps(value: Any) -> str:
    """JSON text as `JSON.stringify` writes it: compact, keys in insertion order, non-ASCII as is."""
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def with_turns(session: SessionRecord, turns: list[TurnRecord]) -> SessionRecord:
    """The session record as stored turns change it."""
    last = turns[-1] if turns else None
    updated: SessionRecord = {**session}
    updated["turns"] = len(turns)
    updated["updatedAt"] = last["at"] if last else session["createdAt"]
    updated["status"] = "ended" if last and last["ended"] else "active"
    return updated


def check_append(id: str, turns: list[TurnRecord], turn: TurnRecord) -> Literal["append", "retry"]:
    """Whether `turn` can be appended after `turns`: `append`, `retry` (already stored, identical), or a conflict."""
    index = turn["index"]
    if index == len(turns):
        return "append"
    if 0 <= index < len(turns) and same_json(turns[index], turn):
        return "retry"
    raise SessionStoreError("conflict", f"session {id} has {len(turns)} turns; cannot append turn {index}")


def same_json(a: Any, b: Any) -> bool:
    """Whether two JSON values are the same: object members in any order, array items in order, `true` never `1`."""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if isinstance(a, dict) or isinstance(b, dict):
        return (
            isinstance(a, dict)
            and isinstance(b, dict)
            and a.keys() == b.keys()
            and all(same_json(v, b[k]) for k, v in a.items())
        )
    if isinstance(a, list | tuple) or isinstance(b, list | tuple):
        return (
            isinstance(a, list | tuple)
            and isinstance(b, list | tuple)
            and len(a) == len(b)
            and all(map(same_json, a, b))
        )
    if isinstance(a, int | float) and isinstance(b, int | float):
        return a == b
    return type(a) is type(b) and a == b


def filter_sessions(
    records: list[SessionRecord], *, agent: str | None = None, before: str | None = None, limit: int | None = None
) -> list[SessionRecord]:
    """Apply a session filter to session records, most recently updated first (ties by id)."""
    kept = [
        r for r in records if (agent is None or r["agent"] == agent) and (before is None or r["updatedAt"] < before)
    ]
    kept.sort(key=lambda r: r["id"])
    kept.sort(key=lambda r: r["updatedAt"], reverse=True)
    return kept[:limit] if limit is not None else kept
