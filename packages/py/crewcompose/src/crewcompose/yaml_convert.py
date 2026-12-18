"""Node tree -> plain Python values: anchors expand into shared objects (with the same "excessive alias
count" guard the TypeScript validator's YAML library uses), and mapping keys become strings the way
JavaScript would convert them (`1` -> "1", `null` -> "")."""

from __future__ import annotations

import math
from dataclasses import dataclass
from decimal import Decimal
from typing import Any

from .yaml_nodes import _Alias, _Map, _Node, _Scalar, _Seq
from .yaml_scalars import _NO_VALUE

MAX_ALIAS_COUNT = 100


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


@dataclass(slots=True)
class _AnchorData:
    count: int = 1
    alias_count: int = 0
    res: Any = _NO_VALUE


class _ExcessiveAliases(Exception):
    pass


class _RecursiveAlias(Exception):
    pass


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
