"""Helpers for structured conditions (WORKFLOW_SPEC.md §9.2) as evals/v1 uses them.

The conditions themselves are evaluated by `crewcompose.holds`; this adds a lookup that tells a
missing path from JSON `null`, and JSON equality for expectations.
"""

from __future__ import annotations

import re
from typing import Any, Final, TypeAlias

from crewcompose import holds

__all__ = ["MISSING", "Condition", "holds", "json_equal", "lookup"]

#: A condition as written: `{path, equals}`, `{path, in}`, `{path, not_in}`, `{path, exists}`,
#: `{all}`, `{any}`, `{not}`, or `{every | some, where}`.
Condition: TypeAlias = dict[str, Any]


class _Missing:
    """A path that holds nothing: unlike `None` (JSON `null`), it equals nothing."""

    _instance: _Missing | None = None

    def __new__(cls) -> _Missing:
        if cls._instance is None:
            cls._instance = super().__new__(cls)
        return cls._instance

    def __repr__(self) -> str:
        return "MISSING"

    def __bool__(self) -> bool:
        return False


#: What `lookup` returns for a path that holds nothing.
MISSING: Final = _Missing()

_INDEX = re.compile(r"0|[1-9][0-9]*")


def lookup(scope: Any, path: str) -> Any:
    """The value at a dotted path (`a.b.0.c`), or MISSING. List elements are numbered from 0."""
    value = scope
    for segment in path.split("."):
        if isinstance(value, list) and _INDEX.fullmatch(segment) and int(segment) < len(value):
            value = value[int(segment)]
        elif isinstance(value, dict) and segment in value:
            value = value[segment]
        else:
            return MISSING
    return value


def json_equal(a: Any, b: Any) -> bool:
    """Whether two JSON values are equal (objects and lists compared as JSON; `true` is not `1`)."""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return a == b
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(json_equal(x, y) for x, y in zip(a, b, strict=True))
    if isinstance(a, dict) and isinstance(b, dict):
        return len(a) == len(b) and all(key in b and json_equal(value, b[key]) for key, value in a.items())
    if isinstance(a, str) and isinstance(b, str):
        return a == b
    return a is b
