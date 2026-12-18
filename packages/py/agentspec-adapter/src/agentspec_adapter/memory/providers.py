"""Reference memory and knowledge providers: in process memory and in JSON Lines files, ranked lexically."""

from __future__ import annotations

import inspect
import json
import os
import re
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import replace
from datetime import datetime
from pathlib import Path
from typing import Any

from ..clock import encode_component, epoch_ms, iso, utc_now
from ..sessions.file import hold_lock
from ..types import KnowledgeDocument
from .lexical import passages, rank
from .types import KnowledgeHit, KnowledgeRequest, MemoryItem, MemoryRequest, ScopeKey

#: For `write: auto`: the facts worth keeping from a finished turn (input, response).
ExtractFacts = Callable[[str, str], "list[str] | Awaitable[list[str]]"]


def _expired(item: MemoryItem, retention_ms: int | None, now: float) -> bool:
    return retention_ms is not None and now - epoch_ms(item.created_at) > retention_ms


def _copy(item: MemoryItem) -> MemoryItem:
    return replace(item, score=None)


class _Extracting:
    """`extract` for a provider given an extractor; without one the provider cannot back `write: auto`."""

    def __init__(self, extract: ExtractFacts | None, now: Callable[[], datetime] | None) -> None:
        self._now_fn = now
        if extract is not None:

            async def run(_request: MemoryRequest, input: str, response: str) -> list[str]:
                facts = extract(input, response)
                return list(await facts if inspect.isawaitable(facts) else facts)

            self.extract = run

    def _now(self) -> datetime:
        return self._now_fn() if self._now_fn is not None else utc_now()


class InMemoryMemoryProvider(_Extracting):
    """Keeps memories in process memory, ranked lexically: for tests, examples and the conformance suite."""

    def __init__(self, *, extract: ExtractFacts | None = None, now: Callable[[], datetime] | None = None) -> None:
        super().__init__(extract, now)
        self._items: list[tuple[str, MemoryItem]] = []
        self._ids = 0

    def seed(self, memory: str, text: str, scope: ScopeKey, *, created_at: str | None = None, id: str | None = None) -> MemoryItem:
        """Store an item as it is, for fixtures: `created_at` defaults to now."""
        if id is None:
            self._ids += 1
            id = f"m{self._ids}"
        item = MemoryItem(id, text, created_at or iso(self._now()), scope)
        self._items.append((memory, item))
        return _copy(item)

    def all(self) -> list[tuple[str, MemoryItem]]:
        """Every item of every memory and scope, as (memory, item), for tests."""
        return [(memory, _copy(item)) for memory, item in self._items]

    async def recall(self, request: MemoryRequest, query: str, limit: int) -> list[MemoryItem]:
        now = self._now().timestamp() * 1000
        live = [item for item in self._of(request) if not _expired(item, request.retention_ms, now)]
        return [replace(r.item, score=r.score) for r in rank(query, live, lambda item: item.text, limit)]

    async def remember(self, request: MemoryRequest, text: str) -> MemoryItem:
        return self.seed(request.memory, text, request.scope)

    async def list(self, request: MemoryRequest) -> list[MemoryItem]:
        return [_copy(item) for item in self._of(request)]

    async def forget(self, request: MemoryRequest, ids: list[str] | None = None) -> int:
        doomed = {id(item) for item in self._of(request) if ids is None or item.id in ids}
        self._items = [(memory, item) for memory, item in self._items if id(item) not in doomed]
        return len(doomed)

    def _of(self, request: MemoryRequest) -> list[MemoryItem]:
        return [item for memory, item in self._items if memory == request.memory and item.scope == request.scope]


def file_name(value: str) -> str:
    """A file name for a memory name or scope id that no two values share, even on a case-insensitive file system.

    Percent-encoded as JavaScript's `encodeURIComponent` does, with every upper-case letter
    percent-encoded too, so `UserA` (`%55ser%41`) and `usera` never fold onto the same file.
    """
    return re.sub(r"%[0-9A-F]{2}|[A-Z]", lambda m: m.group(0) if len(m.group(0)) == 3 else f"%{ord(m.group(0)):02X}", encode_component(value))


def _line(row: dict[str, Any]) -> str:
    """One stored line: an item and the scope that owns it."""
    out = {"id": row["id"], "text": row["text"], "createdAt": row["createdAt"]}
    if "scope" in row:
        out["scope"] = row["scope"]
    return json.dumps(out, separators=(",", ":"), ensure_ascii=False) + "\n"


def _owned(row: dict[str, Any], scope: ScopeKey) -> bool:
    stored = row.get("scope")
    return isinstance(stored, dict) and stored.get("scope") == scope.scope and stored.get("id") == scope.id


def _row_expired(row: dict[str, Any], retention_ms: int | None, now: float) -> bool:
    return retention_ms is not None and now - epoch_ms(row["createdAt"]) > retention_ms


class FileMemoryProvider(_Extracting):
    """Keeps each memory's items for one scope id in a JSON Lines file, `<dir>/<memory>/<scope>/<id>.jsonl`, ranked lexically.

    The memory name and the id are encoded with `file_name`, so no two scope ids share a file even
    where the file system ignores case. Each line is `{"id","text","createdAt","scope":{"scope","id"}}`:
    the owning scope is stored with the item and checked on every read, so a line of any other scope
    (or none) is never returned, and `forget` deletes only the requested scope's lines. Every rewrite
    (`forget`, and `remember` dropping items past the memory's retention before it appends) holds
    `<file>.lock`, so a concurrent write can never bring back what was just forgotten.
    """

    def __init__(self, dir: str | os.PathLike[str], *, extract: ExtractFacts | None = None, now: Callable[[], datetime] | None = None) -> None:
        super().__init__(extract, now)
        self.dir = Path(dir)

    async def recall(self, request: MemoryRequest, query: str, limit: int) -> list[MemoryItem]:
        now = self._now().timestamp() * 1000
        live = [item for item in await self.list(request) if not _expired(item, request.retention_ms, now)]
        return [replace(r.item, score=r.score) for r in rank(query, live, lambda item: item.text, limit)]

    async def remember(self, request: MemoryRequest, text: str) -> MemoryItem:
        item = MemoryItem(str(uuid.uuid4()), text, iso(self._now()), request.scope)
        file = self._file(request)
        file.parent.mkdir(parents=True, exist_ok=True)
        async with hold_lock(file):
            if request.retention_ms is not None:
                now = self._now().timestamp() * 1000
                rows = self._rows(file)

                def stale(row: dict[str, Any]) -> bool:
                    return _owned(row, request.scope) and _row_expired(row, request.retention_ms, now)

                if any(stale(row) for row in rows):
                    self._write(file, [row for row in rows if not stale(row)])
            with file.open("a", encoding="utf-8", newline="") as out:
                out.write(_line({"id": item.id, "text": item.text, "createdAt": item.created_at, "scope": {"scope": item.scope.scope, "id": item.scope.id}}))
        return item

    async def list(self, request: MemoryRequest) -> list[MemoryItem]:
        rows = self._rows(self._file(request))
        return [MemoryItem(row["id"], row["text"], row["createdAt"], request.scope) for row in rows if _owned(row, request.scope)]

    async def forget(self, request: MemoryRequest, ids: list[str] | None = None) -> int:
        file = self._file(request)
        file.parent.mkdir(parents=True, exist_ok=True)
        async with hold_lock(file):
            rows = self._rows(file)
            keep = [row for row in rows if not _owned(row, request.scope) or (ids is not None and row["id"] not in ids)]
            if len(keep) != len(rows):
                self._write(file, keep)
            return len(rows) - len(keep)

    def _file(self, request: MemoryRequest) -> Path:
        return self.dir / file_name(request.memory) / request.scope.scope / f"{file_name(request.scope.id)}.jsonl"

    def _rows(self, file: Path) -> list[dict[str, Any]]:
        try:
            text = file.read_text(encoding="utf-8")
        except FileNotFoundError:
            return []
        return [json.loads(line) for line in text.split("\n") if line.strip() != ""]

    def _write(self, file: Path, rows: list[dict[str, Any]]) -> None:
        temp = file.with_name(f"{file.name}.{uuid.uuid4().hex}.tmp")
        temp.write_text("".join(_line(row) for row in rows), encoding="utf-8", newline="")
        os.replace(temp, file)


class InMemoryKnowledgeProvider:
    """A live knowledge store held in process memory, by source name: for tests, examples and the conformance suite."""

    def __init__(self, documents: dict[str, list[KnowledgeDocument]] | None = None) -> None:
        self._documents: dict[str, list[KnowledgeDocument]] = {}
        for source, docs in (documents or {}).items():
            self.add(source, docs)

    def add(self, source: str, documents: list[KnowledgeDocument]) -> None:
        """Add documents to a source (the knowledge entry's name)."""
        self._documents[source] = [*self._documents.get(source, []), *documents]

    async def search(self, request: KnowledgeRequest) -> list[KnowledgeHit]:
        everything = [p for doc in self._documents.get(request.source, []) for p in passages(doc)]
        return [replace(r.item, score=r.score) for r in rank(request.query, everything, lambda p: p.text, request.limit)]
