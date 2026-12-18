"""Shared pieces for pattern strategies: the block, choices in replies, and composition (units and nested patterns)."""

from __future__ import annotations

import dataclasses
import re
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from crewcompose.nested import is_nested_spec, nested_specs

from .types import OutcomeSpec, ResolvedCrew


def block_of(crew: ResolvedCrew) -> dict[str, Any]:
    """The crew's pattern block as a mapping (empty when the crew has none)."""
    return crew.block if isinstance(crew.block, dict) else {}


def parse_choice(text: str, options: Sequence[str]) -> str | None:
    """The first of `options` named as a whole word in a reply, looking at its first line first."""

    def find(line: str) -> str | None:
        best: tuple[str, int] | None = None
        for option in options:
            match = re.search(rf"(?:^|[^a-z0-9_-]){re.escape(option)}(?:$|[^a-z0-9_-])", line, re.IGNORECASE)
            if match and (best is None or match.start() < best[1]):
                best = (option, match.start())
        return best[0] if best else None

    return find(text.split("\n")[0]) or find(text)


def typed_choice(output: Any, options: Sequence[str] | None = None) -> str | None:
    """A typed choice: the `verdict` (or else `decision`) field of a member's structured output
    (agent/v1 §5.4), when it is a string. Patterns read it before parsing the text, so a member
    that declares an output with that field is read as typed data."""
    if not isinstance(output, dict):
        return None
    for field in ("verdict", "decision"):
        value = output.get(field)
        if isinstance(value, str) and (options is None or any(o.lower() == value.lower() for o in options)):
            return value
    return None


@dataclass(frozen=True, slots=True)
class Unit:
    """One piece of work in a composite pattern, as written at one of its `pattern_fields`: a
    member's name (the member is asked directly) or a nested pattern (`{ pattern, <block> }`)."""

    member: str | None = None
    nested: dict[str, Any] | None = None


def unit_of(value: Any) -> Unit | None:
    """Read a unit from a block value; None when it is neither a member name nor a nested pattern."""
    if isinstance(value, str):
        return Unit(member=value)
    return Unit(nested=value) if is_nested_spec(value) else None


def unit_members(crew: ResolvedCrew, value: Any) -> list[str]:
    """The members a unit may message: its member, or for a nested pattern every member the crew has."""
    unit = unit_of(value)
    if unit is None:
        return []
    return [unit.member] if unit.member is not None else [m.name for m in crew.members]


def view_of(crew: ResolvedCrew, spec: dict[str, Any]) -> ResolvedCrew:
    """The crew as a nested pattern sees it: the same members, limits and guards, with the nested
    pattern's manifest and block in place of the outer ones."""
    ref = str(spec.get("pattern"))
    pattern = (crew.nested or {}).get(ref)
    if pattern is None:
        raise KeyError(f'crew "{crew.name}" has no resolved nested pattern {ref}')
    return dataclasses.replace(crew, pattern=pattern, block=spec.get(pattern.block), outcome=OutcomeSpec("last"))


def crew_views(crew: ResolvedCrew) -> list[tuple[ResolvedCrew, str]]:
    """Every pattern a crew runs, with the JSON Pointer of its spec: its own, then each nested one, depth first."""
    out: list[tuple[ResolvedCrew, str]] = []

    def walk(view: ResolvedCrew, at: str) -> None:
        out.append((view, at))
        for inner in nested_specs(view.pattern.pattern_fields, view.block, f"{at}/{view.pattern.block}"):
            walk(view_of(crew, inner.spec), inner.pointer)

    walk(crew, "")
    return out
