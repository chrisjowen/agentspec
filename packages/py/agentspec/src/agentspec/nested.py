"""Nested patterns (composition): a pattern written inside another pattern's block."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from .locations import ReferenceSite, is_object
from .reference import ParseReferenceOptions


def pointer_values(value: Any, path: str) -> list[tuple[str, Any]]:
    """Every (pointer, value) at a JSON Pointer into `value`.

    A `*` segment stands for every item of a list or every value of a mapping, so
    `/branches/*/member` reaches each branch's member. A plain field name is a one-segment pointer.
    """
    found: list[tuple[str, Any]] = [("", value)]
    segments = path[1:].split("/") if path.startswith("/") else [path]
    for segment in segments:
        nxt: list[tuple[str, Any]] = []
        for at, current in found:
            if segment == "*":
                if isinstance(current, list):
                    nxt.extend((f"{at}/{i}", item) for i, item in enumerate(current))
                elif is_object(current):
                    nxt.extend(
                        (f"{at}/{key.replace('~', '~0').replace('/', '~1')}", item) for key, item in current.items()
                    )
            elif is_object(current) and segment in current:
                nxt.append((f"{at}/{segment}", current[segment]))
        found = nxt
    return found


@dataclass(frozen=True, slots=True)
class NestedPattern:
    """A pattern written inside another's block: a mapping with a `pattern` reference and its own block."""

    #: JSON Pointer of the nested spec within the crew document.
    pointer: str
    spec: dict[str, Any]


def is_nested_spec(value: Any) -> bool:
    """Whether a value at a `pattern_fields` pointer is a nested pattern (a string there names a member instead)."""
    return is_object(value) and "pattern" in value


def nested_specs(pattern_fields: list[str], block: Any, at: str) -> list[NestedPattern]:
    """The nested pattern specs in a pattern's block, by its `pattern_fields`; `at` is the block's pointer."""
    out: list[NestedPattern] = []
    for field_name in pattern_fields:
        for found, value in pointer_values(block, field_name):
            if is_nested_spec(value):
                out.append(NestedPattern(f"{at}{found}", value))
    return out


def nested_site(nested: NestedPattern) -> ReferenceSite:
    """The reference site of a nested spec's `pattern`, for locking."""
    return ReferenceSite(
        f"{nested.pointer}/pattern", nested.spec.get("pattern"), ParseReferenceOptions(kind="pattern", allow_bare=True)
    )
