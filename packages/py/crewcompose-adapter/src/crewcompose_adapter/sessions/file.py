"""The file session store: each session a JSON Lines file, readable by the TypeScript runtime's FileSessionStore too."""

from __future__ import annotations

import asyncio
import contextlib
import copy
import errno
import json
import os
import re
import shutil
import threading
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

#: The folder of id reservations. `@` is always percent-encoded in an agent's folder name, so no agent's folder can be it.
_IDS = "@ids"


def file_name(value: str) -> str:
    """A file name for a session id or agent name that no two values share, even on a case-insensitive file system.

    Percent-encoded as JavaScript's `encodeURIComponent` does, with every upper-case letter
    percent-encoded too, so `UserA` (`%55ser%41`) and `usera` never fold onto the same file.
    """
    return re.sub(
        r"%[0-9A-F]{2}|[A-Z]",
        lambda m: m.group(0) if len(m.group(0)) == 3 else f"%{ord(m.group(0)):02X}",
        encode_component(value),
    )


class FileSessionStore:
    """Keeps each session as a JSON Lines file, `<dir>/<agent>/<id>.jsonl` (names percent-encoded).

    The first line is the session record, each further line one turn. `<dir>/@ids/<id>`, created
    exclusively and holding the agent's name, reserves an id across agents, so two agents can never
    both take one id and a session is found without searching. A turn is one appended line; writers
    hold `<file>.lock` around each append, so concurrent processes keep turns in order. A last line
    cut short by a crash is ignored on load.
    """

    durable = True

    def __init__(self, dir: str | os.PathLike[str], *, now: Callable[[], datetime] | None = None) -> None:
        self.dir = Path(dir)
        self._now = now or utc_now

    async def create(self, session: NewSession) -> SessionRecord:
        id = session.get("id") or str(uuid.uuid4())
        at = iso(self._now())
        rest = {k: copy.deepcopy(v) for k, v in session.items() if k != "id"}
        record: SessionRecord = {
            **rest,
            "version": 1,
            "id": id,
            "generation": str(uuid.uuid4()),
            "createdAt": at,
            "updatedAt": at,
            "status": "active",
            "turns": 0,
        }
        (self.dir / _IDS).mkdir(parents=True, exist_ok=True)
        try:
            with self._reservation(id).open("x", encoding="utf-8", newline="") as out:
                out.write(session["agent"])
        except FileExistsError:
            raise SessionStoreError("conflict", f"session {id} already exists") from None
        # Same per-id lock append_turn and delete hold, so a write racing a reused id's delete and
        # re-create always sees a session file either fully gone or fully this one, never a stale append.
        file = self._file(session["agent"], id)
        try:
            (self.dir / file_name(session["agent"])).mkdir(parents=True, exist_ok=True)
            async with hold_lock(file):
                with file.open("x", encoding="utf-8", newline="") as out:
                    out.write(dumps(_header(record)) + "\n")
        except FileExistsError:
            raise SessionStoreError("conflict", f"session {id} already exists") from None
        except BaseException:
            # Give the id back: no session was stored under it.
            self._reservation(id).unlink(missing_ok=True)
            raise
        return record

    async def append_turn(self, id: str, generation: str, turn: TurnRecord) -> None:
        file = self._find(id)
        if file is None:
            raise SessionStoreError("not-found", f"no session {id}")
        async with hold_lock(file):
            try:
                stored = _read_session(file, id)
            except FileNotFoundError:
                raise SessionStoreError("not-found", f"no session {id}") from None
            if stored.session["generation"] != generation:
                raise SessionStoreError(
                    "not-found", f"session {id} was deleted and replaced; this is a different session"
                )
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
        if file is None:
            return None
        try:
            return _read_session(file, id)
        except FileNotFoundError:
            # A reservation whose session was never written (a crash between the two) holds no session.
            return None

    async def list(
        self, *, agent: str | None = None, before: str | None = None, limit: int | None = None
    ) -> list[SessionRecord]:
        records: list[SessionRecord] = []
        for folder in _entries(self.dir):
            if folder == _IDS or (agent is not None and folder != file_name(agent)):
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
            # Only this lock's holder frees a reservation naming this agent, so it is checked again here:
            # another delete may have freed it, and another agent taken the id, while this one waited.
            if self._find(id) != file:
                return
            file.unlink(missing_ok=True)
            self._reservation(id).unlink(missing_ok=True)

    def _file(self, agent: str, id: str) -> Path:
        return self.dir / file_name(agent) / f"{file_name(id)}.jsonl"

    def _reservation(self, id: str) -> Path:
        return self.dir / _IDS / file_name(id)

    def _find(self, id: str) -> Path | None:
        """The file of session `id`, from its reservation, or None when no agent holds the id."""
        try:
            return self._file(self._reservation(id).read_text(encoding="utf-8"), id)
        except FileNotFoundError:
            return None


def _header(record: SessionRecord) -> dict[str, Any]:
    """The fixed fields of a session record: what the first line of its file holds."""
    return {k: v for k, v in record.items() if k not in ("updatedAt", "status", "turns")}


def _read_session(file: Path, id: str) -> StoredSession:
    data = file.read_bytes()
    # Everything before the last newline is complete; anything after it is a torn write, which may
    # stop part-way through a character, so lines are split as bytes and only complete ones decoded.
    parsed: list[Any] = []
    for i, line in enumerate(data.split(b"\n")[:-1]):
        try:
            text = line.decode("utf-8")
            if text.strip() != "":
                parsed.append(json.loads(text))
        except ValueError:
            raise SessionStoreError("corrupt", f"{file}: line {i + 1} is not JSON") from None
    first = parsed[0] if parsed else None
    if not isinstance(first, dict) or first.get("id") != id or first.get("version") != 1:
        raise SessionStoreError("corrupt", f"{file}: not a session record for {id}")
    turns: list[TurnRecord] = parsed[1:]
    return StoredSession(
        with_turns({**first, "updatedAt": first.get("createdAt"), "status": "active", "turns": 0}, turns), turns
    )


def _entries(directory: Path) -> list[str]:
    try:
        return sorted(os.listdir(directory))
    except FileNotFoundError:
        return []


#: What renaming a staged lock into place fails with while another writer holds the lock.
_HELD = {errno.EEXIST, errno.ENOTEMPTY, errno.EPERM, errno.ENOTDIR}


@contextlib.asynccontextmanager
async def hold_lock(file: Path) -> AsyncIterator[None]:
    """Hold `<file>.lock`: a directory holding one file, named by its holder's unique token.

    A writer stages that directory under its own name and renames it into place, which only one
    writer can do, so a held lock always carries its token. The holder touches its token every
    `LOCK_REFRESH_S` from a thread of its own, so a critical section that blocks the event loop
    keeps its lock; a token untouched for `LOCK_STALE_S` was left by a crashed writer, and a waiter
    reclaims the lock by deleting that token (which only one waiter can do, and never to a newer
    holder's token, which has another name) and then the empty directory. Release deletes only the
    caller's own token, so a lock reclaimed from a stalled holder is never torn down by it.
    """
    lock = f"{file}.lock"
    owner = uuid.uuid4().hex
    staged = f"{lock}.{owner}"
    token = os.path.join(lock, owner)
    os.mkdir(staged)
    open(os.path.join(staged, owner), "x").close()
    try:
        await _acquire(file, lock, staged)
    except BaseException:
        shutil.rmtree(staged, ignore_errors=True)
        raise
    stop = threading.Event()
    renewer = threading.Thread(target=_renew, args=(token, stop), name=f"crewcompose-lock-{owner}", daemon=True)
    renewer.start()
    try:
        yield
    finally:
        stop.set()
        renewer.join()
        _release(lock, token)


def _renew(token: str, stop: threading.Event) -> None:
    while not stop.wait(LOCK_REFRESH_S):
        with contextlib.suppress(OSError):
            os.utime(token, None)


def _release(lock: str, token: str) -> None:
    try:
        os.remove(token)
    except OSError:
        # Gone when the lock was reclaimed: then the lock is another writer's, and is left alone.
        return
    # Fails, as it should, once another writer has renamed its own lock into place.
    with contextlib.suppress(OSError):
        os.rmdir(lock)


async def _acquire(file: Path, lock: str, staged: str) -> None:
    deadline = time.monotonic() + LOCK_WAIT_S
    while True:
        try:
            os.rename(staged, lock)
            return
        except OSError as error:
            if error.errno not in _HELD:
                raise
        cleared = _reclaim(lock)
        if time.monotonic() > deadline:
            raise SessionStoreError("conflict", f"{file} is locked by another writer")
        if not cleared:
            await asyncio.sleep(0.01)


def _reclaim(lock: str) -> bool:
    """Clear what a crashed writer left in `lock`: a stale token, or an empty directory. True when the lock may now be free."""
    try:
        tokens = os.listdir(lock)
    except OSError as error:
        return error.errno == errno.ENOENT
    cleared = not tokens
    for name in tokens:
        try:
            age = time.time() - os.stat(os.path.join(lock, name)).st_mtime
        except OSError:
            age = 0.0
        if age > LOCK_STALE_S:
            with contextlib.suppress(OSError):
                os.remove(os.path.join(lock, name))
                cleared = True
    # A held lock is never empty, so this only ever removes a lock its holder has left.
    if cleared:
        with contextlib.suppress(OSError):
            os.rmdir(lock)
    return cleared
