"""The agent/v1 templating rules (SPEC.md §5.2, §5.3): `{{params...}}` templates and `when:` conditions."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from typing import Any

from .diagnostics import DiagnosticCode
from .locations import is_object, pointer, suggest
from .template import TEMPLATE_PATH, ConditionError, condition_paths, holes, normalise_condition, root_of

#: The only root an agent/v1 template or `when:` reads: the session's params.
AGENT_TEMPLATE_ROOTS = frozenset({"params"})

_Add = Callable[[DiagnosticCode, str, str], None]
_Path = list[str | int]


def _hint(name: str, declared: Sequence[str]) -> str:
    close = suggest(name, declared)
    if close:
        return f' (did you mean "{close}"?)'
    return f" (declared: {', '.join(declared)})" if declared else "; the agent declares no params"


def has_param_template(value: Any) -> bool:
    """Whether a value holds a `{{params...}}` template anywhere (mappings and lists deeply)."""
    if isinstance(value, str):
        return any(root_of(expression) == "params" for expression in holes(value))
    if isinstance(value, list):
        return any(has_param_template(item) for item in value)
    if is_object(value):
        return any(has_param_template(item) for item in value.values())
    return False


def check_param_templates(text: str, declared: Sequence[str], ptr: str, add: _Add) -> None:
    """Check the `{{params...}}` holes in a string: each is a dotted path whose second segment is a declared param.

    Any other `{{ }}` is plain text in agent/v1 and is not checked.
    """
    for expression in holes(text):
        if root_of(expression) != "params":
            continue
        if not TEMPLATE_PATH.match(expression):
            add(
                "interpolation",
                ptr,
                f'"{{{{{expression}}}}}" is not a dotted path; templates only read values, as {{{{params.name}}}}',
            )
            continue
        segments = expression.split(".")
        if len(segments) < 2:
            continue
        name = segments[1].removesuffix("?")
        if name not in declared:
            add(
                "unknown-param",
                ptr,
                f'"{{{{{expression}}}}}" reads param "{name}", which the agent does not declare{_hint(name, declared)}',
            )


def _check_strings(value: Any, path: _Path, declared: Sequence[str], add: _Add) -> None:
    if isinstance(value, str):
        check_param_templates(value, declared, pointer(path), add)
    elif isinstance(value, list):
        for i, item in enumerate(value):
            _check_strings(item, [*path, i], declared, add)
    elif is_object(value):
        for key, item in value.items():
            _check_strings(item, [*path, key], declared, add)


def _check_condition(value: Any, path: _Path, declared: Sequence[str], add: _Add) -> None:
    """Check a `when:` condition: well formed, and reading only declared params."""
    if value is None:
        return
    try:
        condition = normalise_condition(value)
    except ConditionError as error:
        add("condition", pointer(path), str(error))
        return
    for read in condition_paths(condition):
        segments = read.split(".")
        if segments[0] != "params" or len(segments) < 2:
            add(
                "unknown-param",
                pointer(path),
                f'"{read}" is not a param; when: reads the session\'s params only, as params.<name>',
            )
        elif segments[1] not in declared:
            add(
                "unknown-param",
                pointer(path),
                f'"{read}" reads param "{segments[1]}", which the agent does not declare{_hint(segments[1], declared)}',
            )


def check_agent_templates(doc: dict[str, Any], add: _Add) -> None:
    """Check an agent file's templates and conditions.

    `{{params...}}` in the prompt, tool descriptions, MCP headers and handler `with:` values names
    declared params; every `when:` is a well-formed condition over declared params; and a guard with
    `when:` is marked `optional: true`, so a guard is never dropped by accident.
    """
    declared = list(doc["params"].keys()) if is_object(doc.get("params")) else []
    if isinstance(doc.get("prompt"), str):
        check_param_templates(doc["prompt"], declared, "/prompt", add)
    if is_object(doc.get("tools")):
        for name, tool in doc["tools"].items():
            if not is_object(tool):
                continue
            if isinstance(tool.get("description"), str):
                check_param_templates(tool["description"], declared, pointer(["tools", name, "description"]), add)
            _check_condition(tool.get("when"), ["tools", name, "when"], declared, add)
    if is_object(doc.get("mcp")):
        for name, server in doc["mcp"].items():
            if not is_object(server):
                continue
            _check_strings(server.get("headers"), ["mcp", name, "headers"], declared, add)
            _check_condition(server.get("when"), ["mcp", name, "when"], declared, add)
    if isinstance(doc.get("skills"), list):
        for i, skill in enumerate(doc["skills"]):
            if is_object(skill):
                _check_condition(skill.get("when"), ["skills", i, "when"], declared, add)
    for section in ("hooks", "guards"):
        by_event = doc.get(section)
        if not is_object(by_event):
            continue
        for event, entries in by_event.items():
            if not isinstance(entries, list):
                continue
            for i, entry in enumerate(entries):
                if not is_object(entry):
                    continue
                at: _Path = [section, event, i]
                _check_strings(entry.get("with"), [*at, "with"], declared, add)
                if section == "hooks":
                    continue
                _check_condition(entry.get("when"), [*at, "when"], declared, add)
                if "when" in entry and entry.get("optional") is not True:
                    add(
                        "required-guard",
                        pointer([*at, "when"]),
                        "a guard with when: must be marked optional: true; without it, a guard is always part of the session",
                    )
