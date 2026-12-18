"""The reference lexical search: the same words, ranking and passages as the TypeScript runtime, so both answer alike."""

from __future__ import annotations

import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace
from typing import Generic, TypeVar

from crewcompose._jsregex import js_trim

from ..types import KnowledgeDocument, KnowledgePartSpec
from .types import KnowledgeHit, KnowledgeIndex

T = TypeVar("T")

_WORD = re.compile(r"[a-z0-9]+")
_PARAGRAPH = re.compile(r"\r?\n[ \t]*\r?\n")


def words(text: str) -> list[str]:
    """The words of a text, for lexical matching: lower-cased runs of ASCII letters and digits."""
    return _WORD.findall(text.lower())


def overlap(query: str, text: str) -> int:
    """How many distinct words of `query` appear in `text`."""
    have = set(words(text))
    return len({w for w in words(query) if w in have})


@dataclass(frozen=True, slots=True)
class Ranked(Generic[T]):
    item: T
    score: int


def rank(query: str, items: Sequence[T], text: Callable[[T], str], limit: int) -> list[Ranked[T]]:
    """The items that share at least one word with `query`, most shared words first, ties in their given order, at most `limit`.

    A query with no words matches every item, in order.
    """
    empty = not words(query)
    scored = [(item, index, 0 if empty else overlap(query, text(item))) for index, item in enumerate(items)]
    kept = sorted((entry for entry in scored if empty or entry[2] > 0), key=lambda entry: (-entry[2], entry[1]))
    return [Ranked(item, score) for item, _, score in kept[: max(limit, 0)]]


def passages(doc: KnowledgeDocument) -> list[KnowledgeHit]:
    """A document split into paragraphs (runs of non-blank lines), each a searchable passage `<path>#<n>`."""
    texts = [t for t in (js_trim(p) for p in _PARAGRAPH.split(doc.text)) if t != ""]
    return [KnowledgeHit(f"{doc.path}#{i + 1}", text, doc.path) for i, text in enumerate(texts)]


class _LexicalIndex:
    def __init__(self, all_passages: list[KnowledgeHit]) -> None:
        self._passages = all_passages

    def search(self, query: str, limit: int) -> list[KnowledgeHit]:
        return [replace(r.item, score=r.score) for r in rank(query, self._passages, lambda p: p.text, limit)]


def lexical_indexer(part: KnowledgePartSpec) -> KnowledgeIndex:
    """The reference indexer for knowledge parts: paragraphs ranked by the query words they contain."""
    return _LexicalIndex([p for doc in part.documents for p in passages(doc)])
