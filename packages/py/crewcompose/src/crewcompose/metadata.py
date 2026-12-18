"""Catalogue `metadata` checks beyond the JSON Schema (agent/v1 §3.1): SPDX, icons, locales and starter prompts."""

from __future__ import annotations

import os
from typing import Any

from ._jsregex import js_regex, js_trim
from .content import FileContent
from .diagnostics import Diagnostic, DiagnosticCode
from .locations import is_object, pointer
from .lock import Lock, resolve_pinned
from .reference import FileReference, ReferenceParseError, parse_reference
from .resolver import ResolveError
from .schemas import SchemaCompileError, compile_foreign_schema, validate_issues

#: The largest icon a `file:` reference may name (agent/v1 §3.1.1).
MAX_ICON_BYTES = 256 * 1024

_PNG_SIGNATURE = bytes([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
_IDSTRING = js_regex(r"^[A-Za-z0-9.-]+$")
_LICENSE_REF = js_regex(r"^(?:DocumentRef-[A-Za-z0-9.-]+:)?LicenseRef-[A-Za-z0-9.-]+$")
_TOKENS = js_regex(r"\(|\)|[^\s()]+")
_OPERATORS = ("AND", "OR", "WITH")


def is_spdx_expression(text: str) -> bool:
    """Whether `text` is an SPDX license expression (SPDX 2.3 Annex D).

    License ids (optionally `+`), `LicenseRef-…`, combined with `AND`, `OR` and `WITH <exception>`,
    in parentheses. Syntax only: ids are not checked against the SPDX list.
    """
    tokens: list[str] = _TOKENS.findall(text)
    if not tokens:
        return False
    at = 0

    def peek() -> str | None:
        return tokens[at] if at < len(tokens) else None

    def license_id(token: str | None) -> bool:
        if token is None or token in _OPERATORS:
            return False
        return bool(_LICENSE_REF.search(token) or _IDSTRING.search(token[:-1] if token.endswith("+") else token))

    def primary() -> bool:
        nonlocal at
        if peek() == "(":
            at += 1
            if not either() or peek() != ")":
                return False
            at += 1
            return True
        if not license_id(peek()):
            return False
        at += 1
        if peek() == "WITH":
            at += 1
            exception = peek()
            if exception is None or not _IDSTRING.search(exception) or exception in _OPERATORS:
                return False
            at += 1
        return True

    def both() -> bool:
        nonlocal at
        if not primary():
            return False
        while peek() == "AND":
            at += 1
            if not primary():
                return False
        return True

    def either() -> bool:
        nonlocal at
        if not both():
            return False
        while peek() == "OR":
            at += 1
            if not both():
                return False
        return True

    return either() and at == len(tokens)


_SVG_PROBLEMS = [
    (js_regex(r"<script[\s>/]", ignore_case=True), "contains a <script>"),
    (js_regex(r"<foreignObject[\s>/]", ignore_case=True), "contains a <foreignObject>"),
    (js_regex(r"<!DOCTYPE|<!ENTITY", ignore_case=True), "declares a DOCTYPE or ENTITY"),
    (js_regex(r"[\s\"'/]on[a-z]+\s*=", ignore_case=True), "has an event handler attribute (on…=)"),
    (js_regex(r"javascript:", ignore_case=True), "contains a javascript: URL"),
    (js_regex(r"@import", ignore_case=True), "contains an @import"),
]
_SVG_TAG = js_regex(r"<svg[\s>]", ignore_case=True)
_HREF = js_regex(r"(?:xlink:)?href\s*=\s*([\"'])(.*?)\1", ignore_case=True)
_URL = js_regex(r"url\(\s*([\"']?)(.*?)\1\s*\)", ignore_case=True)


def unsafe_svg(text: str) -> str | None:
    """Why an SVG is not safe to render (agent/v1 §3.1.1), or None when it is."""
    if not _SVG_TAG.search(text):
        return "is not an SVG document"
    for regex, problem in _SVG_PROBLEMS:
        if regex.search(text):
            return problem
    for regex in (_HREF, _URL):
        for match in regex.finditer(text):
            if not js_trim(match.group(2)).startswith("#"):
                return f"references something outside the document ({match.group(0)})"
    return None


def icon_problem(path: str, data: bytes) -> str | None:
    """Why the bytes of a `file:` icon at `path` are not an acceptable icon, or None."""
    if len(data) > MAX_ICON_BYTES:
        return f"is {len(data)} bytes; an icon may be at most {MAX_ICON_BYTES}"
    lower = path.lower()
    if lower.endswith(".png"):
        return None if data[: len(_PNG_SIGNATURE)] == _PNG_SIGNATURE else "is named .png but is not a PNG image"
    if lower.endswith(".svg"):
        text = data.decode("utf-8", errors="replace")
        problem = unsafe_svg(text[1:] if text.startswith("﻿") else text)
        return f"is not a safe SVG: it {problem}" if problem else None
    return "must be a .png or .svg file"


def metadata_diagnostics(
    doc: dict[str, Any],
    base_dir: str | os.PathLike[str] | None = None,
    lock: Lock | None = None,
) -> list[Diagnostic]:
    """Check a file's catalogue `metadata` beyond its JSON Schema (agent/v1 §3.1).

    The SPDX expression, a `file:` icon's type, size and safety, localised strings and starter
    prompts' `params` against the file's `params` schemas (a crew/v1 file has none).
    """
    diagnostics: list[Diagnostic] = []

    def add(code: DiagnosticCode, ptr: str, message: str) -> None:
        diagnostics.append(Diagnostic(code, ptr, message))

    metadata = doc.get("metadata")
    if not is_object(metadata):
        return diagnostics

    license_ = metadata.get("license")
    if isinstance(license_, str) and not is_spdx_expression(license_):
        add(
            "metadata-license",
            "/metadata/license",
            f'"{license_}" is not an SPDX license expression (for example MIT, Apache-2.0 OR MIT, LicenseRef-Acme)',
        )

    icon = metadata.get("icon")
    if isinstance(icon, str) and icon.startswith("file:") and base_dir is not None:
        try:
            ref = parse_reference(icon, file_only=True)
            resolved = resolve_pinned(ref, base_dir=base_dir, lock=lock)
        except (ReferenceParseError, ResolveError):
            # Syntax, containment, existence and the lock are reported with the file's other references.
            pass
        else:
            content = resolved.content
            problem = (
                icon_problem(ref.path if isinstance(ref, FileReference) else icon, content.data)
                if isinstance(content, FileContent)
                else "must be a file, not a directory"
            )
            if problem:
                add("metadata-icon", "/metadata/icon", f"{icon} {problem}")

    locale = metadata["default_locale"] if isinstance(metadata.get("default_locale"), str) else "en"

    def localised(value: Any, ptr: str) -> None:
        if is_object(value) and locale not in value:
            add("metadata-locale", ptr, f'a localised string must include the default locale "{locale}"')

    localised(metadata.get("title"), "/metadata/title")

    params = doc["params"] if is_object(doc.get("params")) else {}
    ids: set[str] = set()
    starters = metadata.get("starter_prompts")
    if isinstance(starters, list):
        for i, starter in enumerate(starters):
            if not is_object(starter):
                continue
            at = pointer(["metadata", "starter_prompts", i])
            localised(starter.get("label"), f"{at}/label")
            localised(starter.get("prompt"), f"{at}/prompt")
            if isinstance(starter.get("id"), str):
                if starter["id"] in ids:
                    add("schema", f"{at}/id", f'starter prompt id "{starter["id"]}" is used twice')
                ids.add(starter["id"])
            if not is_object(starter.get("params")):
                continue
            for name, value in starter["params"].items():
                where = f"{at}/params{pointer([name])}"
                if name not in params:
                    add(
                        "metadata-params",
                        where,
                        "a crew/v1 file has no params, so its starter prompts take none"
                        if doc.get("spec") == "crew/v1"
                        else f'unknown param "{name}"',
                    )
                    continue
                try:
                    validator = compile_foreign_schema(params[name])
                except SchemaCompileError:
                    continue  # A params schema that does not compile is reported by the core schema.
                for issue in validate_issues(validator, value):
                    add("metadata-params", where + issue.pointer, f'param "{name}" {issue.message}')
    return diagnostics
