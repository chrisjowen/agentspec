"""Compiled policies: the Rego/Cedar engine behind a `file:` reference, and the kest entries an agent or
crew document declares (what `Kest.bind` walks to resolve and preload them)."""

from __future__ import annotations

from collections import OrderedDict
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

_ENGINES = ("rego", "cedar")


@dataclass(slots=True)
class _Policy:
    ref: str
    name: str
    engine_name: str
    engine: Any
    source: str
    package: str | None


def _cedar_safe(value: Any) -> Any:
    """Cedar has no null and no floating point: drop nulls, write floats as strings."""
    if isinstance(value, dict):
        return {k: _cedar_safe(v) for k, v in value.items() if v is not None}
    if isinstance(value, list):
        return [_cedar_safe(v) for v in value if v is not None]
    if isinstance(value, float):
        return str(value)
    return value


class _DecisionCache:
    """A bounded stand-in for Kest's PolicyCache, which keeps every decision: Kest's Rego engine caches one
    per distinct context, and a long-running host sees endless distinct contexts."""

    def __init__(self, size: int = 1024) -> None:
        self._size = size
        self._entries: OrderedDict[str, Any] = OrderedDict()

    def get(self, key: str) -> Any:
        if key in self._entries:
            self._entries.move_to_end(key)
        return self._entries.get(key)

    def set(self, key: str, value: Any) -> None:
        self._entries[key] = value
        self._entries.move_to_end(key)
        while len(self._entries) > self._size:
            self._entries.popitem(last=False)


def _file_ref(ref: str, base: Path) -> Path:
    return (base / ref.removeprefix("file:")).resolve()


def _kest_entries(document: Mapping[str, Any]) -> Iterable[Mapping[str, Any]]:
    """The `with:` of every kest hook and guard entry of an agent or crew document, and the `with:` of every
    crew/v2 gate a kest handler decides."""
    for section in ("hooks", "guards"):
        for entries in (document.get(section) or {}).values():
            for entry in entries or ():
                if isinstance(entry, dict) and entry.get("handler") == "kest":
                    yield entry.get("with") or {}
    for workflow in (document.get("workflows") or {}).values():
        for gate in ((workflow or {}).get("gates") or {}).values():
            if isinstance(gate, dict) and "handler:kest" in (gate.get("by") or ()):
                yield gate.get("with") or {}


def _referenced_files(document: Mapping[str, Any]) -> Iterable[str]:
    """The agent files an agent or crew document references with `file:`: members, templates and agent tools."""
    holders = [
        *(document.get("members") or {}).values(),
        *(document.get("templates") or {}).values(),
        *(document.get("tools") or {}).values(),
    ]
    for holder in holders:
        if isinstance(holder, dict):
            for key in ("agent", "ref"):
                value = holder.get(key)
                if isinstance(value, str) and value.startswith("file:") and value.endswith((".yaml", ".yml")):
                    yield value
