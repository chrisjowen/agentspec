"""The file session store: each session a JSON Lines file, readable by the TypeScript runtime's FileSessionStore too."""

from __future__ import annotations

import asyncio
import contextlib
import copy
import json
import os
import time
import uuid
from collections.abc import AsyncIterator, Callable
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import unquote

from ..clock import encode_component, iso, utc_now
from .types import (
    NewSession,
    SessionRecord,
    SessionStoreError,
    StoredSession,
    TurnRecord,
    check_append,
    dumps,
    filter_sessions,
    with_turns,
)

LOCK_STALE_S = 30.0
LOCK_WAIT_S = 10.0
LOCK_REFRESH_S = 10.0


class FileSessionStore:
    """Keeps each session as a JSON Lines file, `<dir>/<agent>/<id>.jsonl` (names percent-encoded).

    The first line is the session record, each further line one turn. A turn is one appended
    line; writers take `<file>.lock` (created exclusively) around each append, so concurrent
    processes keep turns in order. A last line cut short by a crash is ignored on load.
    """

    durable = True

    def __init__(self, dir: str | os.PathLike[str], *, now: Callable[[], datetime] | None = None) -> None:
        self.dir = Path(dir)
        self._now = now or utc_now

    async def create(self, session: NewSession) -> SessionRecord:
        id = session.get("id") or str(uuid.uuid4())
        if self._find(id) is not None:
            raise SessionStoreError("conflict", f"session {id} already exists")
        at = iso(self._now())
        rest = {k: copy.deepcopy(v) for k, v in session.items() if k != "id"}
        record: SessionRecord = {**rest, "version": 1, "id": id, "createdAt": at, "updatedAt": at, "status": "active", "turns": 0}
        (self.dir / encode_component(session["agent"])).mkdir(parents=True, exist_ok=True)
        try:
            with self._file(session["agent"], id).open("x", encoding="utf-8", newline="") as out:
                out.write(dumps(_header(record)) + "\n")
        except FileExistsError:
            raise SessionStoreError("conflict", f"session {id} already exists") from None
        return record

    async def append_turn(self, id: str, turn: TurnRecord) -> None:
        file = self._find(id)
        if file is None:
            raise SessionStoreError("not-found", f"no session {id}")
        async with hold_lock(file):
            try:
                stored = _read_session(file, id)
            except FileNotFoundError:
                raise SessionStoreError("not-found", f"no session {id}") from None
            if check_append(id, stored.turns, turn) == "retry":
                return
            # Drop a torn last line before appending, so the new turn starts on a line of its own.
            data = file.read_bytes()
            if not data.endswith(b"\n"):
                os.truncate(file, data.rfind(b"\n") + 1)
            with file.open("a", encoding="utf-8", newline="") as out:
                out.write(dumps(turn) + "\n")

    async def load(self, id: str) -> StoredSession | None:
        file = self._find(id)
        return None if file is None else _read_session(file, id)

    async def list(self, *, agent: str | None = None, before: str | None = None, limit: int | None = None) -> list[SessionRecord]:
        records: list[SessionRecord] = []
        for folder in _entries(self.dir):
            if agent is not None and folder != encode_component(agent):
                continue
            for name in _entries(self.dir / folder):
                if name.endswith(".jsonl"):
                    records.append(_read_session(self.dir / folder / name, unquote(name[: -len(".jsonl")])).session)
        return filter_sessions(records, agent=agent, before=before, limit=limit)

    async def delete(self, id: str) -> None:
        file = self._find(id)
        if file is None:
            return
        async with hold_lock(file):
            file.unlink(missing_ok=True)

    def _file(self, agent: str, id: str) -> Path:
        return self.dir / encode_component(agent) / f"{encode_component(id)}.jsonl"

    def _find(self, id: str) -> Path | None:
        name = f"{encode_component(id)}.jsonl"
        for folder in _entries(self.dir):
            file = self.dir / folder / name
            if file.exists():
                return file
        return None


def _header(record: SessionRecord) -> dict[str, Any]:
    """The fixed fields of a session record: what the first line of its file holds."""
    return {k: v for k, v in record.items() if k not in ("updatedAt", "status", "turns")}


def _read_session(file: Path, id: str) -> StoredSession:
    lines = file.read_text(encoding="utf-8").split("\n")
    # Everything before the last newline is complete; anything after it is a torn write.
    complete = [line for line in lines[:-1] if line.strip() != ""]
    parsed: list[Any] = []
    for i, line in enumerate(complete):
        try:
            parsed.append(json.loads(line))
        except ValueError:
            raise SessionStoreError("corrupt", f"{file}: line {i + 1} is not JSON") from None
    first = parsed[0] if parsed else None
    if not isinstance(first, dict) or first.get("id") != id or first.get("version") != 1:
        raise SessionStoreError("corrupt", f"{file}: not a session record for {id}")
    turns: list[TurnRecord] = parsed[1:]
    return StoredSession(with_turns({**first, "updatedAt": first.get("createdAt"), "status": "active", "turns": 0}, turns), turns)


def _entries(directory: Path) -> list[str]:
    try:
        return sorted(os.listdir(directory))
    except FileNotFoundError:
        return []


def read_lock(lock: str) -> str | None:
    try:
        with open(lock, encoding="utf-8") as current:
            return current.read()
    except FileNotFoundError:
        return None


@contextlib.asynccontextmanager
async def hold_lock(file: Path) -> AsyncIterator[None]:
    """Hold `<file>.lock`, written with a unique owner token and renewed every `LOCK_REFRESH_S`
    while held. A lock older than 30 seconds, with no renewal, is taken to be left by a crashed
    writer. Released only if it still carries this call's own token, so a reclaimed lock is never
    torn down from under its new holder.
    """
    lock = f"{file}.lock"
    owner = uuid.uuid4().hex
    deadline = time.monotonic() + LOCK_WAIT_S
    while True:
        try:
            fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            try:
                os.write(fd, owner.encode("utf-8"))
            finally:
                os.close(fd)
            break
        except FileExistsError:
            try:
                age = time.time() - os.stat(lock).st_mtime
            except OSError:
                age = 0.0
            if age > LOCK_STALE_S:
                with contextlib.suppress(FileNotFoundError):
                    os.remove(lock)
            elif time.monotonic() > deadline:
                raise SessionStoreError("conflict", f"{file} is locked by another writer") from None
            else:
                await asyncio.sleep(0.01)

    async def renew() -> None:
        while True:
            await asyncio.sleep(LOCK_REFRESH_S)
            if read_lock(lock) == owner:
                with contextlib.suppress(FileNotFoundError):
                    os.utime(lock, None)

    task = asyncio.ensure_future(renew())
    try:
        yield
    finally:
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task
        if read_lock(lock) == owner:
            with contextlib.suppress(FileNotFoundError):
                os.remove(lock)
