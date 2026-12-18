"""The node tree `_Builder` assembles from ruamel.yaml's parser events: scalars, sequences, mappings and
aliases, each keeping the source offset (and anchor name, for anchors) that `ParsedYaml` needs to report
diagnostics and locate nodes by JSON Pointer."""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any

from ruamel.yaml.events import (
    AliasEvent,
    DocumentStartEvent,
    MappingEndEvent,
    MappingStartEvent,
    ScalarEvent,
    SequenceEndEvent,
    SequenceStartEvent,
)

from .yaml_scalars import _CORE_RESOLVERS, _NO_VALUE, _TAG_PREFIX, _resolve_plain

# ---------------------------------------------------------------------------
# Nodes


@dataclass(eq=False, slots=True)
class _Node:
    offset: int
    anchor: str | None


@dataclass(eq=False, slots=True)
class _Scalar(_Node):
    value: Any


@dataclass(eq=False, slots=True)
class _Seq(_Node):
    items: list[_Node] = field(default_factory=list)


@dataclass(eq=False, slots=True)
class _Map(_Node):
    pairs: list[tuple[_Node, _Node]] = field(default_factory=list)


@dataclass(eq=False, slots=True)
class _Alias(_Node):
    source: _Node


class _YamlProblem(Exception):
    def __init__(self, message: str, offset: int) -> None:
        super().__init__(message)
        self.message = message
        self.offset = offset


def _tag_name(tag: Any) -> str | None:
    if tag is None:
        return None
    return str(getattr(tag, "value", tag))


class _Builder:
    """Builds a node tree from ruamel.yaml parser events."""

    def __init__(self, text: str) -> None:
        self.text = text
        self.anchors: dict[str, _Node] = {}
        self.duplicates: list[int] = []
        self.prev_end = 0

    def _empty_offset(self) -> int:
        # An empty value sits just after its `:` or `-` indicator (and the spaces after it),
        # not where the next token starts.
        text = self.text
        offset = self._skip_blank(self.prev_end)
        if offset < len(text) and text[offset] in ":-" and (offset + 1 == len(text) or text[offset + 1] in " \t\r\n"):
            offset += 1
            while offset < len(text) and text[offset] in " \t":
                offset += 1
            return offset
        return self.prev_end

    def _skip_blank(self, offset: int) -> int:
        """Skip whitespace, line breaks and comments."""
        text = self.text
        while offset < len(text):
            c = text[offset]
            if c in " \t\r\n":
                offset += 1
            elif c == "#":
                end = text.find("\n", offset)
                offset = len(text) if end == -1 else end
            else:
                break
        return offset

    def _content_offset(self, offset: int) -> int:
        """Skip a node's anchor and tag: the TypeScript YAML library positions a node at its content."""
        text = self.text
        while offset < len(text) and text[offset] in "&!":
            while offset < len(text) and text[offset] not in " \t\r\n,[]{}":
                offset += 1
            offset = self._skip_blank(offset)
        return offset

    def build(self, events: Any) -> _Node | None:
        self.root: _Node | None = None
        self.documents = 0
        self.stack: list[_Node] = []
        self.pending_key: list[Any] = []
        for event in events:
            end = event.end_mark.index if event.end_mark is not None else self.prev_end
            self._handle(event)
            self.prev_end = end
        return self.root

    def _attach(self, node: _Node) -> None:
        if not self.stack:
            self.root = node
            return
        parent = self.stack[-1]
        if isinstance(parent, _Seq):
            parent.items.append(node)
        elif isinstance(parent, _Map):
            if self.pending_key[-1] is _NO_VALUE:
                self.pending_key[-1] = node
            else:
                key = self.pending_key[-1]
                self._check_duplicate(parent, key)
                parent.pairs.append((key, node))
                self.pending_key[-1] = _NO_VALUE

    def _handle(self, event: Any) -> None:
        if isinstance(event, DocumentStartEvent):
            self.documents += 1
            if self.documents > 1:
                raise _YamlProblem(
                    "Source contains multiple documents; please use YAML.parseAllDocuments()", event.start_mark.index
                )
            self.anchors = {}
        elif isinstance(event, AliasEvent):
            source = self.anchors.get(event.anchor)
            if source is None:
                raise _YamlProblem(f"Aliased anchor not found: {event.anchor}", event.start_mark.index)
            self._attach(_Alias(event.start_mark.index, None, source))
        elif isinstance(event, ScalarEvent):
            if event.value == "" and event.style is None and event.anchor is None and event.tag is None:
                offset = self._empty_offset()
            else:
                offset = self._content_offset(event.start_mark.index)
            node = _Scalar(offset, event.anchor, self._scalar_value(event))
            if event.anchor is not None:
                self.anchors[event.anchor] = node
            self._attach(node)
        elif isinstance(event, (SequenceStartEvent, MappingStartEvent)):
            offset = event.start_mark.index
            if event.flow_style:
                offset = self._content_offset(offset)
            coll: _Node = (
                _Seq(offset, event.anchor) if isinstance(event, SequenceStartEvent) else _Map(offset, event.anchor)
            )
            if event.anchor is not None:
                self.anchors[event.anchor] = coll
            self._attach(coll)
            self.stack.append(coll)
            if isinstance(coll, _Map):
                self.pending_key.append(_NO_VALUE)
        elif isinstance(event, (SequenceEndEvent, MappingEndEvent)):
            done = self.stack.pop()
            if isinstance(done, _Map):
                self.pending_key.pop()

    @staticmethod
    def _scalar_value(event: ScalarEvent) -> Any:
        text: str = event.value
        tag = _tag_name(event.tag)
        plain = event.implicit[0] if event.implicit else False
        if tag is None or tag == "?":
            return _resolve_plain(text) if plain and event.style is None else text
        if tag.startswith(_TAG_PREFIX):
            kind = tag[len(_TAG_PREFIX) :]
            resolver = _CORE_RESOLVERS.get(kind)
            if resolver is not None:
                value = resolver(text)
                return text if value is _NO_VALUE else value
        # !!str, the non-specific "!" tag, and tags outside the core schema keep the text.
        return text

    def _check_duplicate(self, parent: _Map, key: _Node) -> None:
        if not isinstance(key, _Scalar):
            return
        identity = _key_identity(key.value)
        for other, _ in parent.pairs:
            if isinstance(other, _Scalar) and _key_identity(other.value) == identity:
                self.duplicates.append(key.offset)
                return


def _key_identity(value: Any) -> tuple[str, Any]:
    """JavaScript `===` on resolved scalar values."""
    if value is None:
        return ("null", None)
    if isinstance(value, bool):
        return ("bool", value)
    if isinstance(value, (int, float)):
        if isinstance(value, float) and math.isnan(value):
            return ("nan", object())
        return ("number", float(value))
    return ("string", value)
