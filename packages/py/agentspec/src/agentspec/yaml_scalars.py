"""YAML 1.2 core schema scalar resolution: the regexes and resolvers that decide what a plain scalar's
text means (null, a bool, an int or a float, or else a string), exactly as the TypeScript validator's
YAML library resolves them — not ruamel.yaml's own (YAML 1.1) resolver, which still treats `yes` and
`2024-01-01` specially."""

from __future__ import annotations

import math
import re
from collections.abc import Callable
from typing import Any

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
