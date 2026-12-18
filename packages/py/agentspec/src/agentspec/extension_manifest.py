"""Extension manifests (extension/v1): loading a declared extension, and the references its blocks hold."""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from typing import Any, TypeAlias

from .content import content_file
from .diagnostics import Diagnostic, DiagnosticCode
from .locations import ReferenceSite, is_object, pointer
from .lock import Lock, resolve_pinned
from .reference import ParseReferenceOptions, Reference, ReferenceParseError, RegistryReference, parse_reference
from .resolver import RegistryResolver, Resolved, ResolveError
from .schemas import extension_validator, validate_issues
from .yaml_load import parse_yaml

#: An extension/v1 manifest as parsed (schema/extension.schema.json). A block may name the
#: references inside it by JSON Pointer: `blocks: { ui: { schema, references: { /library: ui-lib } } }`.
ExtensionManifest: TypeAlias = dict[str, Any]


@dataclass(frozen=True, slots=True)
class ExtensionInfo:
    """A declared extension that resolved and loaded."""

    ref: str
    id: str
    version: str
    blocks: list[str]
    events: list[str]

    def to_json(self) -> dict[str, Any]:
        return {"ref": self.ref, "id": self.id, "version": self.version, "blocks": self.blocks, "events": self.events}


@dataclass(frozen=True, slots=True)
class ExtensionFailure:
    """Why a declared extension did not load, as a diagnostic code and message."""

    code: DiagnosticCode
    message: str


_EXTENSION_MANIFESTS = ("extension.yaml", "extension.yml", "extension.json")


def load_extension(
    ref: Reference,
    base_dir: str | os.PathLike[str] | None = None,
    registry: RegistryResolver | None = None,
    lock: Lock | None = None,
) -> tuple[ExtensionManifest, ExtensionInfo] | ExtensionFailure:
    """Resolve one declared extension (held to the lock) and read its manifest."""
    try:
        resolved: Resolved = resolve_pinned(ref, base_dir=base_dir, registry=registry, lock=lock, pin_files=True)
    except ResolveError as error:
        code: DiagnosticCode = (
            "file-escape"
            if error.code == "file-escape"
            else "integrity-mismatch"
            if error.code == "integrity-mismatch"
            else "extension-unresolved"
        )
        return ExtensionFailure(code, error.message)

    data = next(
        (d for d in (content_file(resolved.content, name) for name in _EXTENSION_MANIFESTS) if d is not None), None
    )
    if data is None:
        return ExtensionFailure("extension-invalid", f"{ref.raw} has no {' or '.join(_EXTENSION_MANIFESTS)}")
    text = _decode(data)
    parsed = parse_yaml(text)
    if parsed.diagnostics:
        detail = _pretty_yaml_error(text, parsed.diagnostics[0])
        return ExtensionFailure("extension-invalid", f"{ref.raw}: manifest is not valid YAML: {detail}")
    manifest = parsed.value
    issues = validate_issues(extension_validator, manifest)
    if issues:
        detail = "; ".join(f"{i.pointer or '/'} {i.message}" for i in issues)
        return ExtensionFailure("extension-invalid", f"{ref.raw}: invalid extension manifest: {detail}")
    if isinstance(ref, RegistryReference) and manifest["id"] != ref.name:
        return ExtensionFailure(
            "extension-invalid", f'{ref.raw} resolved to extension "{manifest["id"]}", not "{ref.name}"'
        )
    if resolved.version is not None and manifest["version"] != resolved.version:
        return ExtensionFailure(
            "extension-invalid",
            f"{ref.raw} resolved to version {resolved.version} but its manifest says {manifest['version']}",
        )
    info = ExtensionInfo(
        ref=ref.raw,
        id=manifest["id"],
        version=manifest["version"],
        blocks=list((manifest.get("blocks") or {}).keys()),
        events=[e["name"] for e in manifest.get("events") or []],
    )
    return manifest, info


_MISSING = object()
_INDEX = re.compile(r"0|[1-9][0-9]*")


def value_at(value: Any, ptr: str) -> Any:
    """The value at a JSON Pointer inside a value, or None when there is none."""
    found = _value_at(value, ptr)
    return None if found is _MISSING else found


def _value_at(value: Any, ptr: str) -> Any:
    current = value
    for segment in (p.replace("~1", "/").replace("~0", "~") for p in ptr[1:].split("/")):
        if isinstance(current, list) and _INDEX.fullmatch(segment):
            if int(segment) >= len(current):
                return _MISSING
            current = current[int(segment)]
        elif is_object(current) and segment in current:
            current = current[segment]
        else:
            return _MISSING
    return current


def block_reference_sites(doc: Any, manifests: list[ExtensionManifest]) -> list[ReferenceSite]:
    """The references inside the extension blocks a document uses.

    Each block's manifest names them by JSON Pointer (`references: { /library: ui-lib }`), and
    they are checked and locked like core references.
    """
    sites: list[ReferenceSite] = []
    if not is_object(doc):
        return sites
    for manifest in manifests:
        for key, block in (manifest.get("blocks") or {}).items():
            if key not in doc:
                continue
            for ptr, kind in (block.get("references") or {}).items():
                raw = _value_at(doc[key], ptr)
                if raw is not _MISSING:
                    sites.append(ReferenceSite(pointer([key]) + ptr, raw, ParseReferenceOptions(kind=kind)))
    return sites


def extension_reference_sites(
    doc: Any,
    base_dir: str | os.PathLike[str] | None = None,
    registry: RegistryResolver | None = None,
    lock: Lock | None = None,
) -> list[ReferenceSite]:
    """Every reference inside an agent document's extension blocks, loading its declared extensions to find them."""
    if not is_object(doc) or doc.get("spec") in ("crew/v1", "crew/v2") or not isinstance(doc.get("extensions"), list):
        return []
    manifests: list[ExtensionManifest] = []
    for raw in doc["extensions"]:
        try:
            ref = parse_reference(raw if isinstance(raw, str) else "", kind="ext", allow_bare=True)
        except ReferenceParseError:
            continue
        loaded = load_extension(ref, base_dir, registry, lock)
        if not isinstance(loaded, ExtensionFailure):
            manifests.append(loaded[0])
    return block_reference_sites(doc, manifests)


def _pretty_yaml_error(text: str, d: Diagnostic) -> str:
    """A YAML error as the TypeScript validator's YAML library words it when it throws (prettyErrors)."""
    if d.line is None or d.column is None:
        return d.message
    message = f"{d.message} at line {d.line}, column {d.column}"
    lines = text.split("\n")
    if d.line > len(lines):
        return message
    ci = d.column - 1
    line_str = lines[d.line - 1].rstrip("\r\n")
    if ci >= 60 and len(line_str) > 80:
        trim = min(ci - 39, len(line_str) - 79)
        line_str = "\u2026" + line_str[trim:]
        ci -= trim - 1
    if len(line_str) > 80:
        line_str = line_str[:79] + "\u2026"
    if d.line > 1 and line_str[:ci].strip(" ") == "":
        prev = lines[d.line - 2] + "\n"
        if len(prev) > 80:
            prev = prev[:79] + "\u2026\n"
        line_str = prev + line_str
    if line_str.strip(" ") != "":
        message += f":\n\n{line_str}\n{' ' * ci}^\n"
    return message


def _decode(data: bytes) -> str:
    """TextDecoder().decode: UTF-8 with replacement characters, leading BOM dropped."""
    text = data.decode("utf-8", errors="replace")
    return text[1:] if text.startswith("\ufeff") else text
