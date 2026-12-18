"""Declared secrets and environment values (agent/v1 §10.1, §10.2), and the set of names a file needs."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

from .diagnostics import Diagnostic
from .handlers import HandlerCatalog
from .locations import CORE_KEYS, handler_sites, is_object, pointer

#: A well-formed `${secret:NAME}` placeholder.
SECRET_REF = re.compile(r"\$\{secret:([A-Z][A-Z0-9_]*)\}")
#: A well-formed `${env:NAME}` placeholder.
ENV_REF = re.compile(r"\$\{env:([A-Z][A-Z0-9_]*)\}")


@dataclass(frozen=True, slots=True)
class SecretNeed:
    optional: bool
    users: list[str]
    #: The file's own `used_by` list for this secret, present only when it wrote one.
    used_by: list[str] | None = None

    def to_json(self) -> dict[str, Any]:
        out: dict[str, Any] = {"optional": self.optional, "users": self.users}
        if self.used_by is not None:
            out["used_by"] = self.used_by
        return out


@dataclass(frozen=True, slots=True)
class EnvironmentNeed:
    users: list[str]
    default: str | None = None

    def to_json(self) -> dict[str, Any]:
        out: dict[str, Any] = {}
        if self.default is not None:
            out["default"] = self.default
        out["users"] = self.users
        return out


@dataclass(slots=True)
class Declarations:
    """The secrets and environment values a file needs, each with the parts that use it."""

    #: True when the file has a `secrets` block; otherwise the set is derived from its placeholders and the file is "undeclared".
    declared: bool = False
    secrets: dict[str, SecretNeed] = field(default_factory=dict)
    environment: dict[str, EnvironmentNeed] = field(default_factory=dict)

    def to_json(self) -> dict[str, Any]:
        return {
            "declared": self.declared,
            "secrets": {k: v.to_json() for k, v in self.secrets.items()},
            "environment": {k: v.to_json() for k, v in self.environment.items()},
        }


_CORE = frozenset(CORE_KEYS)
_CREW_PARTS = ("members", "templates", "commands")


def _is_crew(doc: dict[str, Any]) -> bool:
    return doc.get("spec") in ("crew/v1", "crew/v2")


def _part_at(doc: dict[str, Any], path: list[str | int]) -> str | None:
    """The part a string at `path` belongs to: `mcp.<server>`, `tools.<tool>`, `handlers.<handler>`,
    `extensions.<block>`, `members.<member>`, `templates.<template>` or `commands.<command>`."""
    section = path[0] if path else None
    name = path[1] if len(path) > 1 else None
    index = path[2] if len(path) > 2 else None
    if not isinstance(section, str):
        return None
    crew = _is_crew(doc)
    if section in ("hooks", "guards") and isinstance(name, str) and isinstance(index, int):
        entries = doc[section].get(name) if is_object(doc.get(section)) else None
        entry = entries[index] if isinstance(entries, list) and index < len(entries) else None
        return f"handlers.{entry['handler']}" if is_object(entry) and isinstance(entry.get("handler"), str) else None
    named = _CREW_PARTS if crew else ("mcp", "tools")
    if section in named and isinstance(name, str):
        return f"{section}.{name}"
    if not crew and section not in _CORE:
        return f"extensions.{section}"
    return None


def _part_exists(doc: dict[str, Any], part: str) -> bool:
    """Whether a `used_by` entry names a part the file has."""
    section, _, name = part.partition(".")
    if section == "handlers":
        return any(site.handler == name for site in handler_sites(doc))
    if section == "extensions":
        return not _is_crew(doc) and name not in _CORE and name in doc
    if (section in _CREW_PARTS) if _is_crew(doc) else (section in ("mcp", "tools")):
        entries = doc.get(section)
        return is_object(entries) and name in entries
    return False


@dataclass(slots=True)
class _Uses:
    #: The parts that use the name, for `used_by`.
    parts: dict[str, None] = field(default_factory=dict)
    #: Top-level blocks that use it outside any part (a crew pattern's block, say).
    blocks: dict[str, None] = field(default_factory=dict)
    pointers: dict[str, None] = field(default_factory=dict)


def _placeholder_uses(doc: dict[str, Any], pattern: re.Pattern[str]) -> dict[str, _Uses]:
    """Every well-formed placeholder of one kind, by name, with the parts and pointers that use it."""
    uses: dict[str, _Uses] = {}

    def visit(value: Any, path: list[str | int]) -> None:
        if isinstance(value, str):
            for match in pattern.finditer(value):
                use = uses.setdefault(match.group(1), _Uses())
                part = _part_at(doc, path)
                if part:
                    use.parts[part] = None
                else:
                    use.blocks[str(path[0])] = None
                use.pointers[pointer(path)] = None
        elif isinstance(value, list):
            for i, item in enumerate(value):
                visit(item, [*path, i])
        elif is_object(value):
            for key, item in value.items():
                visit(item, [*path, key])

    for key, value in doc.items():
        if key not in ("secrets", "environment"):
            visit(value, [key])
    return uses


def _check_used_by(
    doc: dict[str, Any], at: list[str | int], used_by: Any, derived: dict[str, None], out: list[Diagnostic]
) -> list[str]:
    """Check that `used_by` names parts that exist and lists every part a placeholder shows uses the value."""
    if not isinstance(used_by, list):
        return []
    listed = [p for p in used_by if isinstance(p, str)]
    for i, part in enumerate(listed):
        if not _part_exists(doc, part):
            out.append(
                Diagnostic(
                    "used-by", pointer([*at, "used_by", i]), f'used_by names "{part}", which this file does not have'
                )
            )
    for part in derived:
        if part not in listed:
            out.append(
                Diagnostic("used-by", pointer([*at, "used_by"]), f"{part} also uses {at[1]}; list it in used_by")
            )
    return listed


def check_declarations(doc: Any, catalog: HandlerCatalog | None = None) -> tuple[Declarations, list[Diagnostic]]:
    """Check a file's `secrets` and `environment` declarations and work out the set of names it needs.

    With a `secrets` block every `${secret:NAME}` and every secret a catalogued handler needs
    must be declared, and every declared secret used; `${env:NAME}` must always be declared
    under `environment`.
    """
    out: list[Diagnostic] = []
    declarations = Declarations()
    if not is_object(doc):
        return declarations, out

    secret_uses = _placeholder_uses(doc, SECRET_REF)
    handler_needs: list[tuple[str, str, str]] = []  # (name, part, pointer)
    if catalog is not None:
        for site in handler_sites(doc):
            info = catalog.get(site.handler) if site.handler in catalog else None
            for name in (info or {}).get("secrets") or []:
                handler_needs.append((name, f"handlers.{site.handler}", f"{site.pointer}/handler"))
    derived: dict[str, dict[str, None]] = {name: dict(use.parts) for name, use in secret_uses.items()}
    for name, part, _ in handler_needs:
        derived.setdefault(name, {})[part] = None

    def blocks(uses: dict[str, _Uses], name: str) -> list[str]:
        return list(uses[name].blocks) if name in uses else []

    declared = doc.get("secrets") if is_object(doc.get("secrets")) else None
    if declared is not None:
        declarations.declared = True
        for name, use in secret_uses.items():
            if name in declared:
                continue
            for ptr in use.pointers:
                out.append(Diagnostic("undeclared-secret", ptr, f"secret {name} is not declared under secrets"))
        for name, part, ptr in handler_needs:
            if name not in declared:
                out.append(
                    Diagnostic(
                        "undeclared-secret",
                        ptr,
                        f'handler "{part[9:]}" needs secret {name}, which is not declared under secrets',
                    )
                )
        for name, entry in declared.items():
            if not is_object(entry):
                continue
            parts = derived.get(name, {})
            listed = _check_used_by(doc, ["secrets", name], entry.get("used_by"), parts, out)
            users = sorted({*parts, *listed, *blocks(secret_uses, name)})
            if not users:
                out.append(
                    Diagnostic(
                        "unused-secret",
                        pointer(["secrets", name]),
                        f"secret {name} is used by nothing; remove it, or say what uses it in used_by",
                    )
                )
            declarations.secrets[name] = SecretNeed(
                optional=entry.get("optional") is True,
                users=users,
                used_by=listed if isinstance(entry.get("used_by"), list) else None,
            )
    else:
        for name, parts in derived.items():
            declarations.secrets[name] = SecretNeed(optional=False, users=sorted({*parts, *blocks(secret_uses, name)}))

    environment = doc.get("environment") if is_object(doc.get("environment")) else {}
    env_uses = _placeholder_uses(doc, ENV_REF)
    for name, use in env_uses.items():
        if name in environment:
            continue
        for ptr in use.pointers:
            out.append(
                Diagnostic("undeclared-environment", ptr, f"environment value {name} is not declared under environment")
            )
    for name, entry in environment.items():
        if not is_object(entry):
            continue
        parts = dict(env_uses[name].parts) if name in env_uses else {}
        listed = _check_used_by(doc, ["environment", name], entry.get("used_by"), parts, out)
        default = entry.get("default")
        declarations.environment[name] = EnvironmentNeed(
            users=sorted({*parts, *listed, *blocks(env_uses, name)}),
            default=default if isinstance(default, str) else None,
        )
    return declarations, out
