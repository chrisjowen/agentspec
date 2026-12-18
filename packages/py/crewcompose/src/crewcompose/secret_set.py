"""The effective secret and environment set of an agent or crew file: what a host must provision (§10.1)."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from typing import Any

from .content import content_file
from .declarations import Declarations
from .diagnostics import Diagnostic
from .handlers import HandlerCatalog
from .locations import is_object, pointer
from .lock import Lock, resolve_pinned
from .reference import FileReference, ReferenceParseError, parse_reference
from .resolver import RegistryResolver, ResolveError
from .validate import read_text, validate_document
from .yaml_load import parse_yaml


@dataclass(slots=True)
class EffectiveEntry:
    """One name in a file's effective set: whether it may be missing, and every part that uses it."""

    optional: bool
    users: list[str]
    #: Environment values only: the default, when every user gives the same one.
    default: str | None = None

    def to_json(self) -> dict[str, Any]:
        out: dict[str, Any] = {"optional": self.optional, "users": self.users}
        if self.default is not None:
            out["default"] = self.default
        return out


@dataclass(slots=True)
class EffectiveSet:
    """Its own secrets and environment plus every member's, template's and sub-agent's."""

    #: False when the file, or a member or sub-agent file, has no `secrets` block.
    declared: bool = True
    secrets: dict[str, EffectiveEntry] = field(default_factory=dict)
    environment: dict[str, EffectiveEntry] = field(default_factory=dict)
    #: Problems that stopped a file from being read: the set is then incomplete.
    diagnostics: list[Diagnostic] = field(default_factory=list)

    def to_json(self) -> dict[str, Any]:
        return {
            "declared": self.declared,
            "secrets": {k: v.to_json() for k, v in self.secrets.items()},
            "environment": {k: v.to_json() for k, v in self.environment.items()},
            "diagnostics": [d.to_json() for d in self.diagnostics],
        }


def _merge(into: dict[str, EffectiveEntry], name: str, entry: EffectiveEntry, prefix: str) -> None:
    users = [f"{prefix}{u}" for u in entry.users]
    existing = into.get(name)
    if existing is None:
        into[name] = EffectiveEntry(entry.optional, users, entry.default)
        return
    existing.optional = existing.optional and entry.optional
    existing.users = sorted({*existing.users, *users})
    if existing.default != entry.default:
        existing.default = None


def _add(out: EffectiveSet, declarations: Declarations | None, prefix: str) -> None:
    if declarations is None:
        return
    out.declared = out.declared and declarations.declared
    for name, s in declarations.secrets.items():
        _merge(out.secrets, name, EffectiveEntry(s.optional, s.users), prefix)
    for name, e in declarations.environment.items():
        _merge(out.environment, name, EffectiveEntry(e.default is not None, e.users, e.default), prefix)


def _agent_sites(doc: dict[str, Any]) -> list[tuple[str, str, str]]:
    """(part, pointer, raw) where a document references agent files that bring secrets of their own."""
    sites: list[tuple[str, str, str]] = []
    if doc.get("spec") in ("crew/v1", "crew/v2"):
        for section in ("members", "templates"):
            entries = doc.get(section)
            if not is_object(entries):
                continue
            for name, entry in entries.items():
                if is_object(entry) and isinstance(entry.get("agent"), str):
                    sites.append((f"{section}.{name}", pointer([section, name, "agent"]), entry["agent"]))
    elif is_object(doc.get("tools")):
        for name, tool in doc["tools"].items():
            if is_object(tool) and isinstance(tool.get("ref"), str):
                sites.append((f"tools.{name}", pointer(["tools", name, "ref"]), tool["ref"]))
    return sites


def effective_set(
    path: str | os.PathLike[str],
    registry: RegistryResolver | None = None,
    handlers: HandlerCatalog | None = None,
    lock: Lock | None = None,
) -> EffectiveSet:
    """The effective secret and environment set of an agent or crew file on disk.

    Its own, plus every member's, template's and sub-agent's, each user named through the part
    that brings it in (`members.lead > mcp.github`). `crewcompose secrets` prints it.
    """
    out = EffectiveSet()
    absolute = os.path.abspath(path)
    _visit(out, read_text(absolute), os.path.dirname(absolute), "", registry, handlers, lock, {absolute})
    return out


def _visit(
    out: EffectiveSet,
    text: str,
    base_dir: str | None,
    prefix: str,
    registry: RegistryResolver | None,
    handlers: HandlerCatalog | None,
    lock: Lock | None,
    seen: set[str],
) -> None:
    parsed = parse_yaml(text)
    if parsed.diagnostics or not is_object(parsed.value):
        out.diagnostics.extend(
            Diagnostic(d.code, d.pointer, f"{prefix}{d.message}", d.line, d.column) for d in parsed.diagnostics
        )
        return
    doc = parsed.value
    result = validate_document(
        doc, base_dir=base_dir, registry=registry, handlers=handlers, lock=lock if prefix == "" else None
    )
    out.diagnostics.extend(
        Diagnostic(d.code, d.pointer, f"{prefix}{d.message}", d.line, d.column) for d in result.diagnostics
    )
    _add(out, result.declarations, prefix)
    for part, at, raw in _agent_sites(doc):
        try:
            ref = (
                parse_reference(raw, file_only=True)
                if part.startswith("tools.")
                else parse_reference(raw, kind="agent")
            )
        except ReferenceParseError:
            continue
        child = f"{prefix}{part} > "
        try:
            if isinstance(ref, FileReference):
                if base_dir is None:
                    continue
                file = os.path.abspath(os.path.join(base_dir, ref.path))
                if file in seen:
                    continue
                _visit(out, read_text(file), os.path.dirname(file), child, registry, handlers, None, {*seen, file})
            else:
                resolved = resolve_pinned(ref, registry=registry)
                config = content_file(resolved.content, "config.yaml")
                if config is not None:
                    _visit(out, config.decode("utf-8", errors="replace"), None, child, registry, handlers, None, seen)
        except (ResolveError, FileNotFoundError) as error:
            message = error.message if isinstance(error, ResolveError) else str(error)
            out.diagnostics.append(Diagnostic("reference-unresolved", at, f"{prefix}{message}"))
