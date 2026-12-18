"""Lineage bookkeeping: the trust and taint state `Kest` keeps per session, and matching an event against
the `kest@1` block's taint rules for `Kest.record`."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from .events import KestEvent, glob_match
from .settings import TaintRule

#: The `classification:` values a lineage entry can carry.
_CLASSIFICATIONS = ("system", "data", "critic", "snapshot", "sanitizer")


@dataclass(slots=True)
class _Lineage:
    passport: Any
    #: SHA-256 of the newest entry (the chain tip), None for an empty lineage.
    tip: str | None = None
    trust: int | None = None
    taints: frozenset[str] = frozenset()


def _rule_matches(rule: TaintRule, event: KestEvent) -> bool:
    for key, globs in rule.match.items():
        value = event.subject.get(key)
        if value is None or not any(glob_match(g, value) for g in globs):
            return False
    return True
