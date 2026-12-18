"""Memory and knowledge sources: the tools they generate and their providers (agent/v1 §6.6, §6.7)."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal

from .diagnostics import DiagnosticCode
from .handlers import HandlerCatalog, handler_with_validator
from .locations import is_object, pointer, suggest
from .schemas import validate_issues


@dataclass(frozen=True, slots=True)
class GeneratedTool:
    """A tool the runtime generates for a memory or knowledge source."""

    name: str
    block: Literal["memory", "knowledge"]
    source: str


def generated_tools(doc: Any) -> list[GeneratedTool]:
    """The tools an agent's `memory` and `knowledge` blocks generate.

    `recall_<name>` for `read: tool` (the default), `remember_<name>` for `write: tool`, and
    `search_<name>` for a knowledge source with `search: tool` (the default).
    """
    out: list[GeneratedTool] = []
    if not is_object(doc):
        return out
    if is_object(doc.get("memory")):
        for name, entry in doc["memory"].items():
            if not is_object(entry):
                continue
            if entry.get("read", "tool") == "tool":
                out.append(GeneratedTool(f"recall_{name}", "memory", name))
            if entry.get("write") == "tool":
                out.append(GeneratedTool(f"remember_{name}", "memory", name))
    if is_object(doc.get("knowledge")):
        for name, entry in doc["knowledge"].items():
            if is_object(entry) and entry.get("search", "tool") == "tool":
                out.append(GeneratedTool(f"search_{name}", "knowledge", name))
    return out


def check_sources(
    doc: dict[str, Any], catalog: HandlerCatalog | None, add: Callable[[DiagnosticCode, str, str], None]
) -> None:
    """Check the `memory` and `knowledge` blocks beyond their schema.

    Generated tool names must not collide with the agent's own tools, and, given the runtime's
    catalogue, every provider must be registered for its kind and its `with:` must match the
    provider's schema.
    """
    declared = set(doc["tools"]) if is_object(doc.get("tools")) else set()
    for tool in generated_tools(doc):
        if tool.name in declared:
            add(
                "schema",
                pointer(["tools", tool.name]),
                f'tool "{tool.name}" collides with the tool {tool.block}.{tool.source} generates; rename one of them',
            )
    if catalog is None:
        return
    block: Literal["memory", "knowledge"]
    for block in ("memory", "knowledge"):
        sources = doc.get(block)
        if not is_object(sources):
            continue
        for name, entry in sources.items():
            if not is_object(entry) or not isinstance(entry.get("provider"), str):
                continue
            provider: str = entry["provider"]
            at = pointer([block, name])
            info = catalog.get(provider)
            if info is None:
                hint = suggest(provider, [k for k, v in catalog.items() if block in (v.get("kinds") or [])])
                add(
                    "unknown-provider",
                    f"{at}/provider",
                    f'unknown {block} provider "{provider}"' + (f' (did you mean "{hint}"?)' if hint else ""),
                )
                continue
            if block not in (info.get("kinds") or []):
                add("provider-kind", f"{at}/provider", f'"{provider}" is not registered as a {block} provider')
                continue
            validator = handler_with_validator(info)
            if validator is not None:
                value = entry["with"] if "with" in entry and entry["with"] is not None else {}
                for issue in validate_issues(validator, value):
                    add(
                        "provider-with",
                        f"{at}/with{issue.pointer}",
                        f'{issue.message} (schema from provider "{provider}")',
                    )
