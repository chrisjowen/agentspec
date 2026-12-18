"""The ``io`` rules a JSON Schema cannot express (SPEC.md §5.5)."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

from .locations import is_object, pointer
from .template import holes

#: The named modalities of ``io``, besides text. A file part's modality comes from its media type.
MODALITIES: tuple[str, ...] = ("image", "audio", "video", "file")

_MEDIA_PATTERN = re.compile(r"^[a-z0-9][a-z0-9!#$&^_.+-]*/(\*|[a-z0-9][a-z0-9!#$&^_.+-]*)$")
_TOP_LEVEL = frozenset({"image", "audio", "video"})


@dataclass(frozen=True, slots=True)
class IoIssue:
    """One ``io`` rule a JSON Schema cannot express."""

    pointer: str
    message: str


def io_issues(doc: dict[str, Any]) -> list[IoIssue]:
    """An ``image``, ``audio`` or ``video`` pattern must name that top-level type, a ``file``
    pattern must not name one of them, and a file param's ``contentMediaType`` must be a media
    type pattern with ``base64`` as its only encoding, and no template hole names a file param
    itself, which would put the file into text."""
    issues: list[IoIssue] = []
    io = doc.get("io")
    if is_object(io):
        for direction in ("input", "output"):
            block = io.get(direction)
            if not is_object(block):
                continue
            for modality in MODALITIES:
                spec = block.get(modality)
                if not is_object(spec) or not isinstance(spec.get("types"), list):
                    continue
                for i, type_ in enumerate(spec["types"]):
                    if not isinstance(type_, str) or not _MEDIA_PATTERN.match(type_):
                        continue
                    top = type_.split("/", 1)[0]
                    at = pointer(["io", direction, modality, "types", i])
                    if modality != "file" and top != modality:
                        issues.append(
                            IoIssue(
                                at, f'"{type_}" is not an {modality} type; {modality} patterns start with "{modality}/"'
                            )
                        )
                    if modality == "file" and top in _TOP_LEVEL:
                        issues.append(IoIssue(at, f'"{type_}" belongs under {top}, not file'))
    params = doc.get("params")
    if is_object(params):
        for name, schema in params.items():
            if not is_object(schema) or "contentMediaType" not in schema:
                continue
            at = pointer(["params", name])
            media = schema["contentMediaType"]
            if not isinstance(media, str) or not _MEDIA_PATTERN.match(media):
                issues.append(
                    IoIssue(
                        f"{at}/contentMediaType",
                        "a file param's contentMediaType must be a media type or pattern, e.g. application/pdf or image/*",
                    )
                )
            if "contentEncoding" in schema and schema["contentEncoding"] != "base64":
                issues.append(
                    IoIssue(
                        f"{at}/contentEncoding",
                        "a file param's contentEncoding must be base64 (or absent, for a URL)",
                    )
                )
    issues.extend(_file_holes(doc))
    return issues


def _template_sites(doc: dict[str, Any]) -> list[tuple[str, str]]:
    """The strings agent/v1 fills as templates (SPEC.md §5.2), with their pointers."""
    sites: list[tuple[str, str]] = []

    def walk(value: Any, path: list[str | int]) -> None:
        if isinstance(value, str):
            sites.append((pointer(path), value))
        elif isinstance(value, list):
            for i, item in enumerate(value):
                walk(item, [*path, i])
        elif is_object(value):
            for key, item in value.items():
                walk(item, [*path, key])

    walk(doc.get("prompt"), ["prompt"])
    for key, field_ in (("tools", "description"), ("mcp", "headers")):
        entries = doc.get(key)
        if is_object(entries):
            for name, entry in entries.items():
                if is_object(entry):
                    walk(entry.get(field_), [key, name, field_])
    for section in ("hooks", "guards"):
        by_event = doc.get(section)
        if not is_object(by_event):
            continue
        for event, entries in by_event.items():
            if isinstance(entries, list):
                for i, entry in enumerate(entries):
                    if is_object(entry):
                        walk(entry.get("with"), [section, event, i, "with"])
    return sites


def _file_holes(doc: dict[str, Any]) -> list[IoIssue]:
    """Holes that name a file param itself (``{{params.photo}}``) rather than its media type, size, name or URL."""
    params = doc.get("params")
    files = (
        [name for name, schema in params.items() if is_object(schema) and "contentMediaType" in schema]
        if is_object(params)
        else []
    )
    issues: list[IoIssue] = []
    if not files:
        return issues
    for at, text in _template_sites(doc):
        for expression in holes(text):
            root, *rest = expression.removesuffix("?").split(".")
            if root == "params" and len(rest) == 1 and rest[0] in files:
                name = rest[0]
                issues.append(
                    IoIssue(
                        at,
                        f'"{{{{{expression}}}}}" would put the file param "{name}" into text; '
                        f"use {{{{params.{name}.media_type}}}}, .size or .name",
                    )
                )
    return issues
