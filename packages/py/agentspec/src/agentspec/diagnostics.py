"""Validation diagnostics."""

from __future__ import annotations

import unicodedata
from dataclasses import dataclass
from typing import Any, Literal, TypeAlias

DiagnosticCode: TypeAlias = Literal[
    "yaml",
    "schema",
    "unknown-key",
    "prompt",
    "invalid-reference",
    "reference-kind",
    "file-escape",
    "file-not-found",
    "reference-unresolved",
    "integrity-mismatch",
    "extension-unresolved",
    "extension-invalid",
    "extension-conflict",
    "extension-block",
    "unknown-event",
    "hook-only-event",
    "unknown-handler",
    "handler-kind",
    "handler-with",
    "unknown-provider",
    "provider-kind",
    "provider-with",
    "literal-secret",
    "invalid-secret-placeholder",
    "io",
    "metadata-license",
    "metadata-icon",
    "metadata-locale",
    "metadata-params",
    "evals-invalid",
    "undeclared-secret",
    "unused-secret",
    "undeclared-environment",
    "used-by",
    "workspace-escape",
    "workspace-glob",
    "workspace-egress",
    "output-schema",
    "output-kind",
    "pattern-unresolved",
    "pattern-invalid",
    "pattern-block",
    "unknown-member",
    "member-override",
    "limit-widened",
    "interpolation",
    "unknown-param",
    "condition",
    "required-guard",
]


@dataclass(frozen=True, slots=True)
class Diagnostic:
    """One validation problem. Every diagnostic in agent/v1 and crew/v1 is an error: nothing loads with a warning."""

    code: DiagnosticCode
    #: JSON Pointer into the agent or crew document; '' is the document itself.
    pointer: str
    message: str
    #: 1-based source position, when the document came from YAML text.
    line: int | None = None
    column: int | None = None

    def to_json(self) -> dict[str, Any]:
        """The JSON shape the TypeScript validator prints (line/column omitted when unknown)."""
        out: dict[str, Any] = {"code": self.code, "pointer": self.pointer, "message": self.message}
        if self.line is not None:
            out["line"] = self.line
        if self.column is not None:
            out["column"] = self.column
        return out


# Approximation of ICU root collation (what JavaScript's String.prototype.localeCompare uses)
# for the characters that appear in pointers and codes: whitespace, then punctuation and
# symbols in CLDR order, then digits, then letters compared case-insensitively.
_VARIABLE_ORDER = "\t\n\v\f\r _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$"
_VARIABLE_WEIGHT = {c: i for i, c in enumerate(_VARIABLE_ORDER)}


def _primary(c: str) -> tuple[int, int]:
    if c in _VARIABLE_WEIGHT:
        return (0, _VARIABLE_WEIGHT[c])
    if "0" <= c <= "9":
        return (1, ord(c))
    if c.isalpha():
        return (2, ord(c.lower()))
    return (3, ord(c))


def _collation_key(s: str) -> tuple[Any, ...]:
    decomposed = unicodedata.normalize("NFD", s)
    base = "".join(c for c in decomposed if not unicodedata.combining(c))
    primary = tuple(_primary(c) for c in base)
    secondary = tuple(ord(c) for c in decomposed if unicodedata.combining(c))
    tertiary = tuple(1 if c.isupper() else 0 for c in base)
    return (primary, secondary, tertiary, s)


def sort_diagnostics(diagnostics: list[Diagnostic]) -> list[Diagnostic]:
    """Drop repeats (same code, pointer and message) and order by line, then pointer, then code."""
    seen: set[tuple[str, str, str]] = set()
    unique: list[Diagnostic] = []
    for d in diagnostics:
        key = (d.code, d.pointer, d.message)
        if key in seen:
            continue
        seen.add(key)
        unique.append(d)
    return sorted(unique, key=lambda d: (d.line or 0, _collation_key(d.pointer), _collation_key(d.code)))
