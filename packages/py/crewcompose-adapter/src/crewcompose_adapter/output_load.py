"""Resolve an agent's `output:` (§5.4) at load: its schema, or for kind ui the ui@1 block's component library."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from typing import Any, Literal, TypeAlias

from crewcompose import Diagnostic, Reference, Resolved, read_output_schema, read_ui_library

from .types import ExtensionSpec, JsonOutputSpec, JsonSchema, OutputSpec, UiLibrarySpec, UiOutputSpec

#: Resolves one reference held to the lock, reporting a failure as a diagnostic (load_parts.py's `fetch_part`).
FetchPart: TypeAlias = Callable[[str, str, Literal["schemas", "ui-lib"]], "tuple[Reference, Resolved] | None"]


def resolve_output(
    agent: dict[str, Any], extensions: Sequence[ExtensionSpec], fetch: FetchPart, diagnostics: list[Diagnostic]
) -> OutputSpec | None:
    """The agent's `output:` as an OutputSpec: a kind json schema read inline or from its
    `schema_ref`, or for kind ui the ui@1 block's component library, resolved and compiled. The
    document has been validated, so only resolution can fail here."""
    output = agent.get("output")
    if not isinstance(output, dict):
        return None
    require = output.get("require") is not False
    on_invalid = output.get("on_invalid")
    retries = (
        on_invalid["retries"] if isinstance(on_invalid, dict) and isinstance(on_invalid.get("retries"), int) else 1
    )

    if output.get("kind") == "ui":
        block = next((e.blocks.get("ui") for e in extensions if e.id == "ui"), None)
        if not isinstance(block, dict) or not isinstance(block.get("library"), str):
            diagnostics.append(Diagnostic("output-kind", "/output/kind", "kind: ui needs a ui block with a library"))
            return None
        part = fetch(block["library"], "/ui/library", "ui-lib")
        if part is None:
            return None
        ref, resolved = part
        try:
            manifest, _ = read_ui_library(resolved.content, ref, resolved.version)
        except ValueError as error:
            diagnostics.append(Diagnostic("output-schema", "/ui/library", str(error)))
            return None
        fallback = block.get("fallback")
        max_bytes = block.get("max_bytes")
        return UiOutputSpec(
            library=UiLibrarySpec(block["library"], resolved.url, resolved.integrity, manifest),
            require=require,
            retries=retries,
            components=[str(c) for c in block["components"]] if isinstance(block.get("components"), list) else None,
            fallback=fallback if fallback in ("markdown", "omit") else "text",
            max_bytes=max_bytes if isinstance(max_bytes, int) else 65_536,
        )

    schema: JsonSchema
    if isinstance(output.get("schema_ref"), str):
        part = fetch(output["schema_ref"], "/output/schema_ref", "schemas")
        if part is None:
            return None
        try:
            schema, _ = read_output_schema(part[1].content, output["schema_ref"])
        except ValueError as error:
            diagnostics.append(Diagnostic("output-schema", "/output/schema_ref", str(error)))
            return None
    else:
        schema = output["schema"] if isinstance(output.get("schema"), dict) else {}
    return JsonOutputSpec(schema, require, retries, output["text"] if isinstance(output.get("text"), str) else None)
