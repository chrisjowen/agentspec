"""Reference memory and knowledge providers: in process memory and in JSON Lines files, ranked lexically."""

from __future__ import annotations

import inspect
import json
import os
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import replace
from datetime import datetime
from pathlib import Path

from ..clock import encode_component, epoch_ms, iso, utc_now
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


def _line(item: MemoryItem) -> str:
    return json.dumps({"id": item.id, "text": item.text, "createdAt": item.created_at}, separators=(",", ":"), ensure_ascii=False) + "\n"


class FileMemoryProvider(_Extracting):
    """Keeps each memory's items for one scope id in a JSON Lines file, `<dir>/<memory>/<scope>/<id>.jsonl`.

    The id is percent-encoded; items are ranked lexically. Items past the memory's retention are
    dropped whenever the file is written.
    """

    def __init__(self, dir: str | os.PathLike[str], *, extract: ExtractFacts | None = None, now: Callable[[], datetime] | None = None) -> None:
        super().__init__(extract, now)
        self.dir = Path(dir)

    async def recall(self, request: MemoryRequest, query: str, limit: int) -> list[MemoryItem]:
        now = self._now().timestamp() * 1000
        live = [item for item in self._read(request) if not _expired(item, request.retention_ms, now)]
        return [replace(r.item, score=r.score) for r in rank(query, live, lambda item: item.text, limit)]

    async def remember(self, request: MemoryRequest, text: str) -> MemoryItem:
        item = MemoryItem(str(uuid.uuid4()), text, iso(self._now()), request.scope)
        file = self._file(request)
        file.parent.mkdir(parents=True, exist_ok=True)
        if request.retention_ms is not None:
            now = self._now().timestamp() * 1000
            items = self._read(request)
            if any(_expired(old, request.retention_ms, now) for old in items):
                self._write(request, [old for old in items if not _expired(old, request.retention_ms, now)])
        with file.open("a", encoding="utf-8", newline="") as out:
            out.write(_line(item))
        return item

    async def list(self, request: MemoryRequest) -> list[MemoryItem]:
        return self._read(request)

    async def forget(self, request: MemoryRequest, ids: list[str] | None = None) -> int:
        items = self._read(request)
        keep = [] if ids is None else [item for item in items if item.id not in ids]
        if len(keep) != len(items):
            self._write(request, keep)
        return len(items) - len(keep)

    def _file(self, request: MemoryRequest) -> Path:
        return self.dir / encode_component(request.memory) / request.scope.scope / f"{encode_component(request.scope.id)}.jsonl"

    def _read(self, request: MemoryRequest) -> list[MemoryItem]:
        try:
            text = self._file(request).read_text(encoding="utf-8")
        except FileNotFoundError:
            return []
        out: list[MemoryItem] = []
        for line in text.split("\n"):
            if line.strip() == "":
                continue
            value = json.loads(line)
            out.append(MemoryItem(value["id"], value["text"], value["createdAt"], request.scope))
        return out

    def _write(self, request: MemoryRequest, items: list[MemoryItem]) -> None:
        file = self._file(request)
        temp = file.with_name(f"{file.name}.{os.getpid()}.tmp")
        temp.write_text("".join(_line(item) for item in items), encoding="utf-8", newline="")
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
