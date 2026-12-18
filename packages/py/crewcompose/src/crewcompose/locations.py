"""Where things live in an agent or crew document: core keys and events, reference and handler sites, JSON Pointers."""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any, Literal

from .reference import ParseReferenceOptions, Reference, parse_reference

#: The fixed top-level keys of agent/v1.
CORE_KEYS: tuple[str, ...] = (
    "spec",
    "name",
    "version",
    "description",
    "extensions",
    "prompt",
    "prompt_ref",
    "model",
    "io",
    "params",
    "tools",
    "mcp",
    "skills",
    "hooks",
    "guards",
    "memory",
    "knowledge",
    "session",
    "metadata",
    "evals",
    "workspace",
    "secrets",
    "environment",
    "limits",
    "output",
)

#: Hook and guard events defined by agent/v1. Extensions may add more.
CORE_EVENTS: tuple[str, ...] = (
    "on_session_start",
    "before_turn",
    "after_turn",
    "before_tool_call",
    "after_tool_call",
    "before_response",
    "on_session_end",
    "before_memory_write",
    "after_recall",
    "on_memory_forget",
    "on_limit",
    "on_model_switch",
    "before_compaction",
    "after_compaction",
)

#: Events a guard cannot attach to: a deletion the person asked for fires these as hooks only.
HOOK_ONLY_EVENTS: tuple[str, ...] = ("on_memory_forget",)

#: The fixed top-level keys of crew/v1.
CREW_KEYS: tuple[str, ...] = (
    "spec",
    "name",
    "version",
    "description",
    "pattern",
    "members",
    "outcome",
    "limits",
    "session",
    "hooks",
    "guards",
    "metadata",
    "evals",
    "secrets",
    "environment",
)

#: Hook and guard events defined by crew/v1. Patterns may add more.
CREW_EVENTS: tuple[str, ...] = (
    "on_crew_start",
    "before_message",
    "after_message",
    "on_round_end",
    "before_vote",
    "on_crew_end",
)


def is_object(value: Any) -> bool:
    """A JSON object (a mapping), as opposed to an array or a scalar."""
    return isinstance(value, dict)


def pointer(path: Iterable[str | int]) -> str:
    """JSON Pointer (RFC 6901) for a path of keys and indexes."""
    return "".join("/" + str(p).replace("~", "~0").replace("/", "~1") for p in path)


def pointer_path(ptr: str) -> list[str]:
    """Path segments of a JSON Pointer."""
    if ptr == "":
        return []
    return [p.replace("~1", "/").replace("~0", "~") for p in ptr[1:].split("/")]


@dataclass(frozen=True, slots=True)
class ReferenceSite:
    """A value in an agent document that the spec defines as a reference."""

    pointer: str
    #: The value as written; not necessarily a string, so callers can report it.
    raw: Any
    options: ParseReferenceOptions

    def parse(self) -> Reference:
        """Parse `raw` (which must be a string) with this site's options. Raises ReferenceParseError."""
        return parse_reference(self.raw, self.options)


def reference_sites(doc: Any) -> list[ReferenceSite]:
    """Every reference site in an agent or crew document (by its `spec`), in document order.

    Non-string values are included so callers can report them.
    """
    sites: list[ReferenceSite] = []
    if not is_object(doc):
        return sites
    if doc.get("spec") == "crew/v1":
        return crew_reference_sites(doc)

    def add(path: list[str | int], raw: Any, options: ParseReferenceOptions) -> None:
        sites.append(ReferenceSite(pointer(path), raw, options))

    if isinstance(doc.get("extensions"), list):
        for i, raw in enumerate(doc["extensions"]):
            add(["extensions", i], raw, ParseReferenceOptions(kind="ext", allow_bare=True))
    if "prompt_ref" in doc:
        add(["prompt_ref"], doc["prompt_ref"], ParseReferenceOptions(kind="prompts"))
    if is_object(doc.get("output")) and "schema_ref" in doc["output"]:
        add(["output", "schema_ref"], doc["output"]["schema_ref"], ParseReferenceOptions(kind="schemas"))
    if isinstance(doc.get("skills"), list):
        for i, raw in enumerate(doc["skills"]):
            # A skill is a reference, or {ref, when}.
            if is_object(raw) and "ref" in raw:
                add(["skills", i, "ref"], raw["ref"], ParseReferenceOptions(kind="skills"))
            else:
                add(["skills", i], raw, ParseReferenceOptions(kind="skills"))
    if is_object(doc.get("tools")):
        for name, tool in doc["tools"].items():
            if not is_object(tool):
                continue
            if "use" in tool:
                add(["tools", name, "use"], tool["use"], ParseReferenceOptions(kind="toolsets"))
            elif tool.get("type") == "agent" and "ref" in tool:
                add(["tools", name, "ref"], tool["ref"], ParseReferenceOptions(file_only=True))
    if is_object(doc.get("mcp")):
        for name, server in doc["mcp"].items():
            if is_object(server) and "ref" in server:
                add(["mcp", name, "ref"], server["ref"], ParseReferenceOptions(kind="mcp"))
    if is_object(doc.get("knowledge")):
        for name, source in doc["knowledge"].items():
            if is_object(source) and "use" in source:
                add(["knowledge", name, "use"], source["use"], ParseReferenceOptions(kind="knowledge"))
    if is_object(doc.get("guards")):
        for event, entries in doc["guards"].items():
            if not isinstance(entries, list):
                continue
            for i, entry in enumerate(entries):
                if is_object(entry) and "use" in entry:
                    add(["guards", event, i, "use"], entry["use"], ParseReferenceOptions(kind="guardsets"))
    sites.extend(_icon_sites(doc))
    return sites


def _icon_sites(doc: dict[str, Any]) -> list[ReferenceSite]:
    """A `file:` icon in `metadata` (agent/v1 §3.1.1): a reference like any other, so it is contained, hashed and locked.

    An `https://` icon is not a reference.
    """
    icon = doc["metadata"].get("icon") if is_object(doc.get("metadata")) else None
    if isinstance(icon, str) and icon.startswith("file:"):
        return [ReferenceSite("/metadata/icon", icon, ParseReferenceOptions(file_only=True))]
    return []


def evals_sites(doc: Any) -> list[ReferenceSite]:
    """The eval suites a file names in `evals` (EVALS_SPEC.md §1).

    Not reference sites of the file: runtimes ignore them and its lock does not list them.
    """
    if not is_object(doc) or not isinstance(doc.get("evals"), list):
        return []
    return [
        ReferenceSite(pointer(["evals", i]), raw, ParseReferenceOptions(kind="evals"))
        for i, raw in enumerate(doc["evals"])
    ]


def crew_reference_sites(doc: Any) -> list[ReferenceSite]:
    """Every reference site in a crew document: its pattern and its members' agent files."""
    sites: list[ReferenceSite] = []
    if not is_object(doc):
        return sites
    if "pattern" in doc:
        sites.append(ReferenceSite("/pattern", doc["pattern"], ParseReferenceOptions(kind="pattern", allow_bare=True)))
    if is_object(doc.get("members")):
        for name, member in doc["members"].items():
            if is_object(member) and "agent" in member:
                sites.append(
                    ReferenceSite(
                        pointer(["members", name, "agent"]), member["agent"], ParseReferenceOptions(kind="agent")
                    )
                )
    sites.extend(_icon_sites(doc))
    return sites


@dataclass(frozen=True, slots=True)
class HandlerSite:
    """A hook or guard entry that names a handler."""

    pointer: str
    section: Literal["hooks", "guards"]
    event: str
    handler: str
    #: The entry's `with:` value (None when absent).
    with_: Any


def handler_sites(doc: Any) -> list[HandlerSite]:
    sites: list[HandlerSite] = []
    if not is_object(doc):
        return sites
    section: Literal["hooks", "guards"]
    for section in ("hooks", "guards"):
        events = doc.get(section)
        if not is_object(events):
            continue
        for event, entries in events.items():
            if not isinstance(entries, list):
                continue
            for i, entry in enumerate(entries):
                if is_object(entry) and isinstance(entry.get("handler"), str):
                    sites.append(
                        HandlerSite(pointer([section, event, i]), section, event, entry["handler"], entry.get("with"))
                    )
    return sites


def suggest(word: str, candidates: Iterable[str]) -> str | None:
    """Closest candidate within a small edit distance, for "did you mean" hints."""
    best: str | None = None
    best_distance = max(2, len(word) // 3) + 1
    for candidate in candidates:
        d = _edit_distance(word, candidate)
        if d < best_distance:
            best = candidate
            best_distance = d
    return best


def _edit_distance(a: str, b: str) -> int:
    previous = list(range(len(b) + 1))
    for i in range(1, len(a) + 1):
        current = [i]
        for j in range(1, len(b) + 1):
            cost = 0 if a[i - 1] == b[j - 1] else 1
            current.append(min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost))
        previous = current
    return previous[len(b)]
