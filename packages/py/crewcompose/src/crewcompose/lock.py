"""Lock files: every reference of an agent or crew document resolved to an exact version, URL and integrity."""

from __future__ import annotations

import dataclasses
import json
import os
import re
from dataclasses import dataclass, field
from typing import Any, Literal, TypeAlias

from .diagnostics import Diagnostic
from .locations import evals_sites, is_object, reference_sites
from .reference import REGISTRY_KINDS, FileReference, Reference, ReferenceParseError, RegistryKind, RegistryReference
from .resolver import RegistryResolver, Resolved, ResolveError, resolve_reference


@dataclass(frozen=True, slots=True)
class LockEntry:
    """One resolved reference in a lock file."""

    kind: RegistryKind | Literal["file"]
    url: str
    integrity: str
    #: Exact version, for registry references.
    version: str | None = None

    def to_json(self) -> dict[str, Any]:
        out: dict[str, Any] = {"kind": self.kind}
        if self.version is not None:
            out["version"] = self.version
        out["url"] = self.url
        out["integrity"] = self.integrity
        return out


#: The specs a lock file can belong to. `evals/v1` is the eval lock (`<base>.evals.lock`) of a file's `evals` suites.
LockSpec: TypeAlias = Literal["agent/v1", "crew/v1", "evals/v1"]


@dataclass(frozen=True, slots=True)
class LiveEntry:
    """A live knowledge store: searched through a provider, so nothing about it can be locked."""

    provider: str
    kind: Literal["knowledge"] = "knowledge"

    def to_json(self) -> dict[str, Any]:
        return {"kind": self.kind, "provider": self.provider}


@dataclass(slots=True)
class Lock:
    """The contents of a lock file (config.lock for config.yaml, crew.lock for crew.yaml), keyed by each reference exactly as written."""

    references: dict[str, LockEntry] = field(default_factory=dict)
    lock_version: Literal[1] = 1
    spec: LockSpec = "agent/v1"
    #: Knowledge sources that are live stores, by name: recorded so a reader sees they are not locked. Empty (and not written) when there are none.
    live: dict[str, LiveEntry] = field(default_factory=dict)

    def to_json(self) -> dict[str, Any]:
        """The lock as the JSON value written to disk (before key sorting)."""
        out: dict[str, Any] = {
            "lockVersion": self.lock_version,
            "spec": self.spec,
            "references": {ref: entry.to_json() for ref, entry in self.references.items()},
        }
        if self.live:
            out["live"] = {name: entry.to_json() for name, entry in self.live.items()}
        return out


def resolve_pinned(
    ref: Reference,
    *,
    base_dir: str | os.PathLike[str] | None = None,
    registry: RegistryResolver | None = None,
    lock: Lock | None = None,
    pin_files: bool = False,
) -> Resolved:
    """Resolve a reference honouring a lock.

    A registry reference resolves at the locked exact version and must hash to the locked
    integrity. A `#sha256-` pin is always checked. With `pin_files`, `file:` references are
    also held to the lock's hash (validation does; re-locking does not).
    """
    entry = lock.references.get(ref.raw) if lock is not None else None
    if entry is not None and isinstance(ref, RegistryReference) and entry.version is not None:
        resolved = resolve_reference(dataclasses.replace(ref, version=entry.version), base_dir, registry)
    else:
        resolved = resolve_reference(ref, base_dir, registry)
    if (
        entry is not None
        and (isinstance(ref, RegistryReference) or pin_files)
        and entry.integrity != resolved.integrity
    ):
        raise ResolveError(
            "integrity-mismatch",
            f"{ref.raw} no longer matches the lock file (locked {entry.integrity}, got {resolved.integrity}); run crewcompose lock",
        )
    if isinstance(ref, RegistryReference) and ref.integrity is not None and ref.integrity != resolved.integrity:
        raise ResolveError(
            "integrity-mismatch", f"{ref.raw} is pinned to {ref.integrity} but resolves to {resolved.integrity}"
        )
    return resolved


@dataclass(slots=True)
class LockResult:
    lock: Lock
    diagnostics: list[Diagnostic]


def create_lock(
    doc: Any,
    *,
    base_dir: str | os.PathLike[str] | None = None,
    registry: RegistryResolver | None = None,
    previous: Lock | None = None,
    update: bool = False,
    evals: bool = False,
) -> LockResult:
    """Resolve every reference in an agent or crew document into a lock.

    The `previous` lock's registry versions are kept unless `update` is set, which
    re-resolves registry references to the newest matching versions. With `evals`, lock the
    file's eval suites (`evals`) instead of its parts: the eval lock, `<base>.evals.lock`.
    """
    references: dict[str, LockEntry] = {}
    diagnostics: list[Diagnostic] = []
    held = None if update else previous
    from .crew import nested_pattern_sites  # crew imports this module
    from .extension_manifest import extension_reference_sites  # likewise

    sites = (
        evals_sites(doc)
        if evals
        else [
            *reference_sites(doc),
            *nested_pattern_sites(doc, base_dir, registry, held),
            *extension_reference_sites(doc, base_dir, registry, held),
        ]
    )
    for site in sites:
        if not isinstance(site.raw, str) or site.raw in references:
            continue
        try:
            ref = site.parse()
        except ReferenceParseError as error:
            diagnostics.append(Diagnostic(error.code, site.pointer, error.message))
            continue
        try:
            resolved = resolve_pinned(ref, base_dir=base_dir, registry=registry, lock=held)
        except ResolveError as error:
            code = error.code if error.code in ("integrity-mismatch", "file-escape") else "reference-unresolved"
            diagnostics.append(Diagnostic(code, site.pointer, error.message))  # type: ignore[arg-type]
            continue
        references[site.raw] = LockEntry(
            kind="file" if isinstance(ref, FileReference) else ref.kind,
            version=resolved.version,
            url=resolved.url,
            integrity=resolved.integrity,
        )
    spec: LockSpec = (
        "evals/v1" if evals else "crew/v1" if is_object(doc) and doc.get("spec") == "crew/v1" else "agent/v1"
    )
    return LockResult(Lock(references, spec=spec, live=_live_sources(doc)), diagnostics)


def _live_sources(doc: Any) -> dict[str, LiveEntry]:
    """An agent's knowledge sources that are live stores (`provider:`), which the lock records as live."""
    live: dict[str, LiveEntry] = {}
    if not is_object(doc) or doc.get("spec") != "agent/v1" or not is_object(doc.get("knowledge")):
        return live
    for name, source in doc["knowledge"].items():
        if is_object(source) and isinstance(source.get("provider"), str):
            live[name] = LiveEntry(source["provider"])
    return live


_ARRAY_INDEX = re.compile(r"0|[1-9][0-9]*")


def _js_key_order(keys: list[str]) -> list[str]:
    """Object.keys(...).sort() fed through Object.fromEntries: array-index keys first in numeric order, the rest by UTF-16 code units."""
    index_keys = sorted((k for k in keys if _ARRAY_INDEX.fullmatch(k) and int(k) < 2**32 - 1), key=int)
    others = sorted((k for k in keys if k not in index_keys), key=lambda k: k.encode("utf-16-be"))
    return index_keys + others


def _canonical(value: Any) -> Any:
    if isinstance(value, list):
        return [_canonical(v) for v in value]
    if isinstance(value, dict):
        return {k: _canonical(value[k]) for k in _js_key_order(list(value))}
    return value


def serialize_lock(lock: Lock) -> str:
    """Deterministic lock file text: JSON with sorted keys, two-space indent and a final newline."""
    return json.dumps(_canonical(lock.to_json()), indent=2, ensure_ascii=False) + "\n"


_INTEGRITY = re.compile(r"sha256-[0-9a-f]{64}")


def _reject_constant(name: str) -> Any:
    raise ValueError(f"invalid JSON value {name}")


def parse_lock(text: str) -> Lock:
    """Parse lock file text. Raises ValueError on anything that is not a lockVersion 1 lock."""
    value = json.loads(text, parse_constant=_reject_constant)
    if (
        not isinstance(value, dict)
        or isinstance(value.get("lockVersion"), bool)
        or value.get("lockVersion") != 1
        or value.get("spec") not in ("agent/v1", "crew/v1", "evals/v1")
        or not isinstance(value.get("references"), dict)
    ):
        raise ValueError("not an agent/v1, crew/v1 or evals/v1 lockVersion 1 lock file")
    kinds = (*REGISTRY_KINDS, "file")
    references: dict[str, LockEntry] = {}
    for ref, entry in value["references"].items():
        if (
            not isinstance(entry, dict)
            or not isinstance(entry.get("kind"), str)
            or entry["kind"] not in kinds
            or not isinstance(entry.get("url"), str)
            or not isinstance(entry.get("integrity"), str)
            or not _INTEGRITY.fullmatch(entry["integrity"])
            or ("version" in entry and not isinstance(entry["version"], str))
        ):
            raise ValueError(f"lock entry for {ref} is malformed")
        references[ref] = LockEntry(
            kind=entry["kind"], url=entry["url"], integrity=entry["integrity"], version=entry.get("version")
        )
    live: dict[str, LiveEntry] = {}
    if "live" in value:
        if not isinstance(value["live"], dict):
            raise ValueError("lock live entries are malformed")
        for name, entry in value["live"].items():
            if (
                not isinstance(entry, dict)
                or entry.get("kind") != "knowledge"
                or not isinstance(entry.get("provider"), str)
            ):
                raise ValueError(f"lock live entry for {name} is malformed")
            live[name] = LiveEntry(entry["provider"])
    return Lock(references, spec=value["spec"], live=live)
