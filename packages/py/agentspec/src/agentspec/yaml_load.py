"""YAML 1.2 (core schema) loading with source positions, built on ruamel.yaml's parser.

ruamel.yaml's own resolver and constructor follow YAML 1.1 habits (timestamps, `<<`
merges), so this module consumes the parser's event stream and builds values itself:

* plain scalars resolve with the YAML 1.2 core schema only (`yes` and `2024-01-01` stay strings);
* `<<` is an ordinary key, never a merge;
* duplicate keys are errors;
* anchors and aliases expand, with the same "excessive alias count" guard as the
  TypeScript validator's YAML library (maxAliasCount 100);
* mapping keys become strings the way JavaScript would convert them (`1` -> "1", `null` -> "").
"""

from __future__ import annotations

import bisect
import math
import re
from collections.abc import Callable
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Any

from ruamel.yaml import YAML
from ruamel.yaml.error import MarkedYAMLError, YAMLError
from ruamel.yaml.events import (
    AliasEvent,
    DocumentStartEvent,
    MappingEndEvent,
    MappingStartEvent,
    ScalarEvent,
    SequenceEndEvent,
    SequenceStartEvent,
)

from .diagnostics import Diagnostic
from .locations import pointer_path

MAX_ALIAS_COUNT = 100

_TAG_PREFIX = "tag:yaml.org,2002:"

# YAML 1.2 core schema, exactly as the TypeScript validator's YAML library defines it.
_NULL = re.compile(r"(?:~|[Nn]ull|NULL)?")
_BOOL = re.compile(r"(?:[Tt]rue|TRUE|[Ff]alse|FALSE)")
_INT_OCT = re.compile(r"0o[0-7]+")
_INT = re.compile(r"[-+]?[0-9]+")
_INT_HEX = re.compile(r"0x[0-9a-fA-F]+")
_FLOAT_NAN = re.compile(r"(?:[-+]?\.(?:inf|Inf|INF)|\.nan|\.NaN|\.NAN)")
_FLOAT_EXP = re.compile(r"[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)[eE][-+]?[0-9]+")
_FLOAT = re.compile(r"[-+]?(?:\.[0-9]+|[0-9]+\.[0-9]*)")

_NO_VALUE = object()


def _resolve_null(text: str) -> Any:
    return None if _NULL.fullmatch(text) else _NO_VALUE


def _resolve_bool(text: str) -> Any:
    return text[0] in "tT" if _BOOL.fullmatch(text) else _NO_VALUE


def _resolve_int(text: str) -> Any:
    if _INT_OCT.fullmatch(text):
        return _js_int(int(text[2:], 8))
    if _INT.fullmatch(text):
        return _js_int(int(text, 10))
    if _INT_HEX.fullmatch(text):
        return _js_int(int(text[2:], 16))
    return _NO_VALUE


def _js_int(value: int) -> int | float:
    """JavaScript numbers are doubles: integers beyond 2**53 lose precision there, so they do here too."""
    return value if abs(value) <= 2**53 else float(value)


def _resolve_float(text: str) -> Any:
    if _FLOAT_NAN.fullmatch(text):
        if text.endswith(("nan", "NaN", "NAN")):
            return math.nan
        return -math.inf if text.startswith("-") else math.inf
    if _FLOAT_EXP.fullmatch(text) or _FLOAT.fullmatch(text):
        return float(text)
    return _NO_VALUE


_CORE_RESOLVERS: dict[str, Callable[[str], Any]] = {
    "null": _resolve_null,
    "bool": _resolve_bool,
    "int": _resolve_int,
    "float": _resolve_float,
}


def _resolve_plain(text: str) -> Any:
    for resolver in (_resolve_null, _resolve_bool, _resolve_int, _resolve_float):
        value = resolver(text)
        if value is not _NO_VALUE:
            return value
    return text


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


# ---------------------------------------------------------------------------
# Node tree -> plain Python values


@dataclass(slots=True)
class _AnchorData:
    count: int = 1
    alias_count: int = 0
    res: Any = _NO_VALUE


class _ExcessiveAliases(Exception):
    pass


class _RecursiveAlias(Exception):
    pass


def _js_number_string(value: float | int) -> str:
    """Number.prototype.toString for the numbers YAML can produce."""
    if isinstance(value, int):
        return str(value)
    if math.isnan(value):
        return "NaN"
    if math.isinf(value):
        return "Infinity" if value > 0 else "-Infinity"
    if value == 0:
        return "0"
    if value.is_integer() and abs(value) < 1e21:
        return str(int(value))
    if 1e-6 <= abs(value) < 1e21:
        return format(Decimal(repr(value)), "f")
    mantissa, _, exponent = repr(value).partition("e")
    exp = int(exponent)
    return f"{mantissa}e{'+' if exp > 0 else '-'}{abs(exp)}"


def _key_string(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return _js_number_string(value)
    if isinstance(value, str):
        return value
    return _flow(value)


def _flow(value: Any) -> str:
    """A compact flow rendering for collection keys (which JavaScript objects cannot hold as such)."""
    if isinstance(value, dict):
        return "{ " + ", ".join(f"{k}: {_flow(v)}" for k, v in value.items()) + " }" if value else "{}"
    if isinstance(value, list):
        return "[ " + ", ".join(_flow(v) for v in value) + " ]" if value else "[]"
    return _key_string(value)


class _Converter:
    def __init__(self) -> None:
        self.anchors: dict[int, _AnchorData] = {}
        self.in_progress: set[int] = set()

    def convert(self, node: _Node | None) -> Any:
        if node is None:
            return None
        if isinstance(node, _Alias):
            return self._alias(node)
        if node.anchor is None:
            return self._value(node)
        data = _AnchorData()
        self.anchors[id(node)] = data
        self.in_progress.add(id(node))
        try:
            data.res = self._value(node)
        finally:
            self.in_progress.discard(id(node))
        return data.res

    def _value(self, node: _Node) -> Any:
        if isinstance(node, _Scalar):
            return node.value
        if isinstance(node, _Seq):
            return [self.convert(item) for item in node.items]
        assert isinstance(node, _Map)
        out: dict[str, Any] = {}
        for key, value in node.pairs:
            k = _key_string(self.convert(key))
            out[k] = self.convert(value)
        return out

    def _alias(self, node: _Alias) -> Any:
        source = node.source
        if id(source) in self.in_progress:
            raise _RecursiveAlias()
        data = self.anchors.get(id(source))
        if data is None:
            self.convert(source)
            data = self.anchors[id(source)]
        data.count += 1
        if data.alias_count == 0:
            data.alias_count = self._alias_count(source)
        if data.count * data.alias_count > MAX_ALIAS_COUNT:
            raise _ExcessiveAliases()
        return data.res

    def _alias_count(self, node: _Node) -> int:
        if isinstance(node, _Alias):
            anchor = self.anchors.get(id(node.source))
            return anchor.count * anchor.alias_count if anchor else 0
        if isinstance(node, _Seq):
            return max((self._alias_count(item) for item in node.items), default=0)
        if isinstance(node, _Map):
            return max((max(self._alias_count(k), self._alias_count(v)) for k, v in node.pairs), default=0)
        return 1


# ---------------------------------------------------------------------------
# Public API


@dataclass(slots=True)
class ParsedYaml:
    #: The document as plain dict/list/str/int/float/bool/None; None when there are diagnostics.
    value: Any
    #: YAML syntax errors, including duplicate keys.
    diagnostics: list[Diagnostic]
    _root: _Node | None = field(repr=False, default=None)
    _line_starts: list[int] = field(repr=False, default_factory=lambda: [0])
    _shift: int = field(repr=False, default=0)

    def position(self, offset: int) -> tuple[int, int]:
        """1-based (line, column) of a character offset into the parsed text."""
        offset += self._shift
        line = bisect.bisect_right(self._line_starts, offset) - 1
        return line + 1, offset - self._line_starts[line] + 1

    def locate(self, ptr: str) -> tuple[int, int] | None:
        """Source position (line, column), 1-based, of the node at a JSON Pointer, or of its nearest existing parent."""
        path: list[str | int] = [int(p) if re.fullmatch(r"0|[1-9][0-9]*", p) else p for p in pointer_path(ptr)]
        for depth in range(len(path), -1, -1):
            node = _get_in(self._root, path[:depth])
            if node is not None:
                return self.position(node.offset)
        return None


def _get_in(root: _Node | None, path: list[str | int]) -> _Node | None:
    """Like the TypeScript YAML library's Document.getIn(path, true): aliases are not followed."""
    node = root
    for key in path:
        if isinstance(node, _Map):
            found = None
            for k, v in node.pairs:
                if isinstance(k, _Scalar) and _segment_matches(k.value, key):
                    found = v
                    break
            node = found
        elif isinstance(node, _Seq):
            node = node.items[key] if isinstance(key, int) and key < len(node.items) else None
        else:
            return None
        if node is None:
            return None
    return node


def _segment_matches(value: Any, key: str | int) -> bool:
    if isinstance(key, int):
        return isinstance(value, (int, float)) and not isinstance(value, bool) and value == key
    return isinstance(value, str) and value == key


def _line_starts(text: str) -> list[int]:
    starts = [0]
    index = text.find("\n")
    while index != -1:
        starts.append(index + 1)
        index = text.find("\n", index + 1)
    return starts


def parse_yaml(text: str) -> ParsedYaml:
    """Parse YAML 1.2 (JSON is valid input) keeping source positions for diagnostics."""
    # A byte order mark is not content, but it still counts as a column (as in the TypeScript validator).
    shift = 1 if text.startswith("\ufeff") else 0
    parsed = ParsedYaml(value=None, diagnostics=[], _line_starts=_line_starts(text), _shift=shift)
    text = text[shift:]

    def problem(message: str, offset: int) -> ParsedYaml:
        line, column = parsed.position(offset)
        parsed.diagnostics.append(Diagnostic("yaml", "", message, line, column))
        return parsed

    builder = _Builder(text)
    try:
        root = builder.build(YAML(typ="safe", pure=True).parse(text))
    except _YamlProblem as error:
        return problem(error.message, error.offset)
    except MarkedYAMLError as error:
        mark = error.problem_mark or error.context_mark
        message = error.problem or error.context or str(error)
        return problem(message.split("\n")[0], mark.index if mark is not None else 0)
    except YAMLError as error:
        position = getattr(error, "position", 0)
        return problem(str(error).split("\n")[0], position if isinstance(position, int) else 0)
    except RecursionError:
        return problem("document is nested too deeply", 0)

    parsed._root = root
    for offset in builder.duplicates:
        problem("Map keys must be unique", offset)
    if parsed.diagnostics:
        return parsed
    try:
        parsed.value = _Converter().convert(root)
    except _ExcessiveAliases:
        return problem("Excessive alias count indicates a resource exhaustion attack", root.offset if root else 0)
    except _RecursiveAlias:
        return problem(
            "An alias refers to its own anchor; recursive structures are not supported", root.offset if root else 0
        )
    except RecursionError:
        return problem("document is nested too deeply", 0)
    return parsed
