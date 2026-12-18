"""The `output` checks (agent/v1 §5.4): output schemas, ui@1 component libraries and their manifests."""

from __future__ import annotations

import os
from collections.abc import Sequence
from typing import Any, Literal, TypeAlias

from jsonschema.protocols import Validator

from .content import Content, content_file
from .diagnostics import Diagnostic, DiagnosticCode
from .extension_manifest import ExtensionInfo, _decode
from .locations import is_object
from .lock import Lock, resolve_pinned
from .reference import FileReference, Reference, ReferenceParseError, RegistryReference, parse_reference
from .resolver import RegistryResolver, Resolved, ResolveError
from .schemas import SchemaCompileError, compile_foreign_schema, ui_library_validator, validate_issues
from .yaml_load import parse_yaml

#: A ui-library/v1 manifest (schema/ui-library.schema.json): a ui@1 component library, as parsed.
UiLibraryManifest: TypeAlias = dict[str, Any]

_SCHEMA_FILES = ("schema.json", "schema.yaml", "schema.yml")
_LIBRARY_FILES = ("library.yaml", "library.yml", "library.json")


def _document(content: Content, names: Sequence[str], raw: str) -> Any:
    data = next((d for d in (content_file(content, name) for name in names) if d is not None), None)
    if data is None:
        raise ValueError(f"{raw} has no {' or '.join(names)}")
    parsed = parse_yaml(_decode(data))
    if parsed.diagnostics:
        raise ValueError(f"{raw}: {parsed.diagnostics[0].message}")
    return parsed.value


def read_output_schema(content: Content, raw: str) -> tuple[dict[str, Any], Validator]:
    """Read an output schema part (a JSON or YAML file, or a directory with schema.json) and compile it.

    Returns the schema and its validator. Raises ValueError with a readable message.
    """
    schema = _document(content, _SCHEMA_FILES, raw)
    if not is_object(schema) and not isinstance(schema, bool):
        raise ValueError(f"{raw} is not a JSON Schema")
    try:
        return (schema if is_object(schema) else {}), compile_foreign_schema(schema)
    except SchemaCompileError as error:
        raise ValueError(f"{raw} does not compile: {error}") from None


def read_ui_library(content: Content, ref: Reference, version: str | None) -> tuple[UiLibraryManifest, Validator]:
    """Read a ui-library/v1 part and compile its tree schema.

    `version` is the version it resolved to, for registry references. Returns the manifest and
    the tree schema's validator. Raises ValueError with a readable message.
    """
    manifest = _document(content, _LIBRARY_FILES, ref.raw)
    issues = validate_issues(ui_library_validator, manifest)
    if issues:
        detail = "; ".join(f"{i.pointer or '/'} {i.message}" for i in issues)
        raise ValueError(f"{ref.raw}: invalid ui-library/v1 manifest: {detail}")
    if isinstance(ref, RegistryReference) and manifest["id"] != ref.name:
        raise ValueError(f'{ref.raw} resolved to library "{manifest["id"]}", not "{ref.name}"')
    if version is not None and manifest["version"] != version:
        raise ValueError(f"{ref.raw} resolved to version {version} but its manifest says {manifest['version']}")
    try:
        return manifest, compile_foreign_schema(manifest["schema"])
    except SchemaCompileError as error:
        raise ValueError(f"{ref.raw}: the tree schema does not compile: {error}") from None


def is_ui_extension(info: ExtensionInfo) -> bool:
    """Whether a declared extension is ui@1."""
    return info.id == "ui" and info.version.split(".")[0] == "1"


def _try_resolve(
    raw: str,
    kind: Literal["schemas", "ui-lib"],
    base_dir: str | os.PathLike[str] | None,
    registry: RegistryResolver | None,
    lock: Lock | None,
) -> tuple[Reference, Resolved] | None:
    """Resolve a reference for a check; failures are reported where the reference itself is checked, so they give None here."""
    try:
        ref = parse_reference(raw, kind=kind)
    except ReferenceParseError:
        return None
    if (base_dir is None) if isinstance(ref, FileReference) else (registry is None):
        return None
    try:
        return ref, resolve_pinned(ref, base_dir=base_dir, registry=registry, lock=lock, pin_files=True)
    except ResolveError:
        return None


def output_problems(
    doc: dict[str, Any],
    extensions: Sequence[ExtensionInfo],
    base_dir: str | os.PathLike[str] | None = None,
    registry: RegistryResolver | None = None,
    lock: Lock | None = None,
) -> list[Diagnostic]:
    """The `output` checks (agent/v1 §5.4): one schema for kind json, ui@1 declared for kind ui,
    schemas that compile, and a ui.library that is a valid component library."""
    problems: list[Diagnostic] = []

    def add(code: DiagnosticCode, ptr: str, message: str) -> None:
        problems.append(Diagnostic(code, ptr, message))

    ui = any(is_ui_extension(e) for e in extensions)
    block = doc.get("ui")
    if ui and is_object(block) and isinstance(block.get("library"), str):
        part = _try_resolve(block["library"], "ui-lib", base_dir, registry, lock)
        if part is not None:
            try:
                read_ui_library(part[1].content, part[0], part[1].version)
            except ValueError as error:
                add("output-schema", "/ui/library", str(error))

    output = doc.get("output")
    if not is_object(output):
        return problems
    if output.get("kind") == "ui":
        if not ui:
            add(
                "output-kind",
                "/output/kind",
                "kind: ui answers with components from the ui@1 extension's library; declare ui@1 in extensions",
            )
        for key in ("schema", "schema_ref", "text"):
            if key in output:
                add(
                    "output-kind",
                    f"/output/{key}",
                    f"{key} is for kind: json; a kind: ui answer's schema is the library's (ui.library)",
                )
        return problems
    if ("schema" in output) == ("schema_ref" in output):
        add("output-schema", "/output", "set exactly one of schema and schema_ref")
        return problems
    if "schema" in output:
        try:
            compile_foreign_schema(output["schema"])
        except SchemaCompileError as error:
            add("output-schema", "/output/schema", f"the schema does not compile: {error}")
    elif isinstance(output.get("schema_ref"), str):
        part = _try_resolve(output["schema_ref"], "schemas", base_dir, registry, lock)
        if part is not None:
            try:
                read_output_schema(part[1].content, output["schema_ref"])
            except ValueError as error:
                add("output-schema", "/output/schema_ref", str(error))
    return problems
