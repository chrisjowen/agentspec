"""The in-memory session store: the default, and for tests."""

from __future__ import annotations

import copy
import uuid
from collections.abc import Callable
from datetime import datetime

from ..clock import iso, utc_now
from .types import (
    NewSession,
    SessionRecord,
    SessionStoreError,
    StoredSession,
    TurnRecord,
    check_append,
    filter_sessions,
    with_turns,
)


class MemorySessionStore:
    """Keeps sessions in process memory. Not durable.

    It holds at most `max_sessions` (default 1000); creating one more drops the least recently updated.
    """

    durable = False

    def __init__(self, *, now: Callable[[], datetime] | None = None, max_sessions: int = 1000) -> None:
        self._now = now or utc_now
        self._max = max_sessions
        #: Dict order is recency order: the least recently updated session first.
        self._sessions: dict[str, StoredSession] = {}

    async def create(self, session: NewSession) -> SessionRecord:
        id = session.get("id") or str(uuid.uuid4())
        if id in self._sessions:
            raise SessionStoreError("conflict", f"session {id} already exists")
        at = iso(self._now())
        record: SessionRecord = {**copy.deepcopy(session), "version": 1, "id": id, "createdAt": at, "updatedAt": at, "status": "active", "turns": 0}
        self._sessions[id] = StoredSession(record, [])
        while len(self._sessions) > self._max:
            del self._sessions[next(iter(self._sessions))]
        return copy.deepcopy(record)

    async def append_turn(self, id: str, turn: TurnRecord) -> None:
        stored = self._sessions.get(id)
        if stored is None:
            raise SessionStoreError("not-found", f"no session {id}")
        if check_append(id, stored.turns, turn) == "retry":
            return
        turns = [*stored.turns, copy.deepcopy(turn)]
        # Move the session to the end: it is now the most recently updated.
        del self._sessions[id]
        self._sessions[id] = StoredSession(with_turns(stored.session, turns), turns)

    async def load(self, id: str) -> StoredSession | None:
        stored = self._sessions.get(id)
        return copy.deepcopy(stored) if stored is not None else None

    async def list(self, *, agent: str | None = None, before: str | None = None, limit: int | None = None) -> list[SessionRecord]:
        records = [copy.deepcopy(s.session) for s in self._sessions.values()]
        return filter_sessions(records, agent=agent, before=before, limit=limit)

    async def delete(self, id: str) -> None:
        self._sessions.pop(id, None)
