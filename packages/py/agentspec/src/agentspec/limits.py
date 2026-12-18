"""agent/v1 `limits` caps (§7.5) and the crew check that `overrides.limits` only tightens them."""

from __future__ import annotations

import math
import os
import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal, TypeAlias, get_args

from .content import content_file
from .diagnostics import DiagnosticCode
from .extension_manifest import _decode
from .locations import is_object, pointer
from .lock import Lock, resolve_pinned
from .reference import ParseReferenceOptions, ReferenceParseError, parse_reference
from .resolver import RegistryResolver
from .yaml_load import parse_yaml

LimitCap: TypeAlias = Literal[
    "max_turns",
    "max_steps",
    "max_tool_calls",
    "tokens.input",
    "tokens.output",
    "tokens.total",
    "timeout",
    "turn_timeout",
    "budget_usd",
]

#: The numeric caps of an agent/v1 `limits` block (§7.5), with `tokens.*` flattened.
LIMIT_CAPS: tuple[LimitCap, ...] = get_args(LimitCap)

_TOKENS = re.compile(r"^([1-9][0-9]*)([kKmM]?)$")
_DURATION = re.compile(r"^([1-9][0-9]*)(ms|s|m|h)$")
_DURATION_UNITS = {"ms": 1, "s": 1_000, "m": 60_000, "h": 3_600_000}


def token_count(value: Any) -> float:
    """`200k` → 200000, `1m` → 1000000; numbers pass through. NaN when malformed."""
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return value
    match = _TOKENS.match(value) if isinstance(value, str) else None
    if match is None:
        return math.nan
    unit = match[2].lower()
    return int(match[1]) * (1_000 if unit == "k" else 1_000_000 if unit == "m" else 1)


def duration_ms(value: Any) -> float:
    """`30s` → 30000; `500ms`, `15m` and `2h` likewise. NaN when malformed."""
    match = _DURATION.match(value) if isinstance(value, str) else None
    if match is None:
        return math.nan
    return int(match[1]) * _DURATION_UNITS[match[2]]


def limit_caps(limits: Any) -> dict[LimitCap, float]:
    """The caps a `limits` block (or an `overrides.limits`) declares, as numbers: durations in ms, tokens as counts."""
    caps: dict[LimitCap, float] = {}
    if not is_object(limits):
        return caps
    for cap in LIMIT_CAPS:
        key, _, sub = cap.partition(".")
        block = limits.get(key)
        raw = (block.get(sub) if is_object(block) else None) if sub else block
        if raw is None:
            continue
        if key == "tokens":
            value = token_count(raw)
        elif key in ("timeout", "turn_timeout"):
            value = duration_ms(raw)
        elif isinstance(raw, (int, float)) and not isinstance(raw, bool):
            value = raw
        else:
            value = math.nan
        if not math.isnan(value):
            caps[cap] = value
    return caps


@dataclass(frozen=True, slots=True)
class WidenedLimit:
    cap: LimitCap
    message: str


def widened_limits(agent_limits: Any, overrides: Any) -> list[WidenedLimit]:
    """The `overrides.limits` caps above the agent's own: a crew may only tighten an agent's limits."""
    own = limit_caps(agent_limits)
    widened: list[WidenedLimit] = []
    for cap, value in limit_caps(overrides).items():
        limit = own.get(cap)
        if limit is not None and value > limit:
            widened.append(
                WidenedLimit(cap, f"{cap} would raise the agent's own limit; a crew can only tighten an agent's limits")
            )
    return widened


_AGENT_REFERENCE = ParseReferenceOptions(kind="agent")


def check_limit_overrides(
    sections: dict[str, Any],
    add: Callable[[DiagnosticCode, str, str], None],
    base_dir: str | os.PathLike[str] | None = None,
    registry: RegistryResolver | None = None,
    lock: Lock | None = None,
) -> None:
    """Check each local member's and template's `overrides.limits` against its agent file's `limits` (`limit-widened`).

    Agent files that cannot be read here are checked when the runtime loads the crew; a
    reference that does not resolve is reported elsewhere.
    """
    if base_dir is None:
        return
    for section, entries in sections.items():
        if not is_object(entries):
            continue
        for name, entry in entries.items():
            if not is_object(entry) or not isinstance(entry.get("agent"), str):
                continue
            overrides = entry.get("overrides")
            if not is_object(overrides) or not is_object(overrides.get("limits")):
                continue
            agent_limits = _read_agent_limits(entry["agent"], base_dir, registry, lock)
            if agent_limits is _UNREADABLE:
                continue
            for widened in widened_limits(agent_limits, overrides["limits"]):
                add(
                    "limit-widened",
                    pointer([section, name, "overrides", "limits", *widened.cap.split(".")]),
                    widened.message,
                )


_UNREADABLE: Any = object()


def _read_agent_limits(
    raw: str, base_dir: str | os.PathLike[str], registry: RegistryResolver | None, lock: Lock | None
) -> Any:
    try:
        ref = parse_reference(raw, _AGENT_REFERENCE)
    except ReferenceParseError:
        return _UNREADABLE
    try:
        resolved = resolve_pinned(ref, base_dir=base_dir, registry=registry, lock=lock, pin_files=True)
    except Exception:
        return _UNREADABLE
    data = content_file(resolved.content, "config.yaml")
    if data is None:
        return _UNREADABLE
    parsed = parse_yaml(_decode(data))
    if parsed.diagnostics or not is_object(parsed.value):
        return _UNREADABLE
    return parsed.value.get("limits")
