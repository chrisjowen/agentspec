"""ui@1 component trees: walking them by a library's rules, their text fallback, and the checks beyond the library's schema."""

from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal

from crewcompose import UiLibraryManifest
from crewcompose.template import TemplateError, render_text

from .policy import glob_match
from .types import UiOutputSpec


@dataclass(frozen=True, slots=True)
class UiEvent:
    """The `ui` event (ui@1): one validated component tree, passed to the host unchanged next to
    its text fallback. Adapters and the runtime never rewrite, drop or re-encode `payload`."""

    #: Unique within the session.
    id: str
    #: The library at its exact resolved version, e.g. `ui-lib://crewcompose/openui@1.0.0`.
    library: str
    #: The tree, exactly as the model produced it and the library's schema accepted it.
    payload: Any
    #: What a host that cannot render UI shows. None with `fallback: omit`.
    fallback: str | None = None
    #: `text/plain`, or `text/markdown` with `fallback: markdown`.
    fallback_type: Literal["text/plain", "text/markdown"] | None = None
    type: Literal["ui"] = "ui"

    def to_json(self) -> dict[str, Any]:
        """The event as the TypeScript runtime streams it."""
        out: dict[str, Any] = {"type": self.type, "id": self.id, "library": self.library, "payload": self.payload}
        if self.fallback is not None:
            out["fallback"] = self.fallback
            out["fallbackType"] = self.fallback_type
        return out


def walk_tree(library: UiLibraryManifest, tree: Any, visit: Callable[[dict[str, Any], str | None], None]) -> None:
    """Visit each node of a tree with its component name, in walk order (a node, then its children), by the library's walk rules."""
    walk = library.get("tree") or {}
    field = walk.get("component", "component")
    places: list[str] = walk.get("children", ["children"])

    def each(value: Any) -> None:
        for item in value if isinstance(value, list) else [value]:
            if isinstance(item, dict):
                node(item)

    def node(n: dict[str, Any]) -> None:
        visit(n, n[field] if isinstance(n.get(field), str) else None)
        for place in places:
            if place.endswith("/*"):
                children = n.get(place[:-2])
                if isinstance(children, dict):
                    for value in children.values():
                        each(value)
            else:
                each(n.get(place))

    each(tree)


def tree_components(library: UiLibraryManifest, tree: Any) -> list[str]:
    """Every component a tree uses, in walk order, repeats included."""
    out: list[str] = []
    walk_tree(library, tree, lambda _node, component: out.append(component) if component is not None else None)
    return out


def tree_fallback(library: UiLibraryManifest, tree: Any) -> str:
    """The tree as text: each node's catalogue `fallback` template (`{{props.title}}` reads the
    node's own fields) on its own line, children after their parent. A node without a
    template, or whose template reads a missing field, adds no line of its own."""
    lines: list[str] = []
    components = library.get("components") or {}

    def visit(node: dict[str, Any], component: str | None) -> None:
        entry = components.get(component) if component is not None else None
        template = entry.get("fallback") if isinstance(entry, dict) else None
        if template is None:
            return
        try:
            line = render_text(template, node).strip()
        except TemplateError:
            return  # A template that reads a field this node lacks gives no line.
        if line:
            lines.append(line)

    walk_tree(library, tree, visit)
    return "\n".join(lines)


def ui_problems(spec: UiOutputSpec, tree: Any) -> list[str]:
    """Problems with a tree beyond the library's schema: the `ui.components` allow-list and the size limit."""
    problems: list[str] = []
    size = len(json.dumps(tree, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
    if size > spec.max_bytes:
        problems.append(f"the tree is {size} bytes; ui.max_bytes allows {spec.max_bytes}")
    if spec.components is not None:
        allowed = spec.components
        found = tree_components(spec.library.manifest, tree)
        denied = list(dict.fromkeys(c for c in found if not any(glob_match(g, c) for g in allowed)))
        if denied:
            names = ", ".join(f'"{c}"' for c in denied)
            problems.append(
                f"component{'s' if len(denied) > 1 else ''} {names} not in ui.components ({', '.join(allowed)})"
            )
    return problems


def library_guide(library: UiLibraryManifest) -> str:
    """What the model is told about a library: its components and what each is for."""
    entries = (library.get("components") or {}).items()
    lines = [f"- {name}: {c['description']}" if c.get("description") else f"- {name}" for name, c in entries]
    description = library.get("description")
    intro = f"Components of the {library['id']} library{f' ({description.strip()})' if description else ''}:"
    return "\n".join([intro, *lines]) if lines else f"Use components of the {library['id']} library."
