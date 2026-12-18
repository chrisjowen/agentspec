"""Build the parts of a ResolvedAgent from validated agent file entries; nothing here reads a reference."""

from __future__ import annotations

import re
from typing import Any

from crewcompose import normalise_condition, parse_yaml

from .context import parse_context_policy
from .fallback import parse_fallback_rule
from .types import HandlerEntry, Match, McpServerSpec, ModelPreferences, RemoteSpec


def conditional(entry: dict[str, Any]) -> dict[str, Any]:
    """An entry's `when:` (validated already) in structured form, and a guard's `optional:`, as keyword arguments."""
    out: dict[str, Any] = {}
    if entry.get("when") is not None:
        out["when"] = normalise_condition(entry["when"])
    if entry.get("optional") is True:
        out["optional"] = True
    return out


def model_preferences(model: dict[str, Any]) -> ModelPreferences:
    fallback = model.get("fallback")
    context = model.get("context")
    return ModelPreferences(
        prefer=[str(p) for p in model.get("prefer", [])],
        reasoning=model.get("reasoning"),
        min_context=parse_context(model["min_context"]) if "min_context" in model else None,
        fallback=[parse_fallback_rule(r, parse_context) for r in fallback if isinstance(r, dict)]
        if isinstance(fallback, list)
        else None,
        context=parse_context_policy(context, parse_context) if isinstance(context, dict) else None,
    )


def parse_context(value: int | str) -> int:
    """`200k` → 200000, `1m` → 1000000; integers pass through."""
    if isinstance(value, int):
        return value
    match = re.fullmatch(r"([1-9][0-9]*)([kKmM]?)", value)
    if not match:
        raise ValueError(f"invalid context size {value!r}")
    unit = match.group(2).lower()
    return int(match.group(1)) * (1_000 if unit == "k" else 1_000_000 if unit == "m" else 1)


def parse_duration(value: str) -> int:
    """`30s` → 30000 (milliseconds); `500ms`, `15m` and `2h` likewise."""
    match = re.fullmatch(r"([1-9][0-9]*)(ms|s|m|h)", value)
    if not match:
        raise ValueError(f"invalid duration {value!r}")
    return int(match.group(1)) * {"ms": 1, "s": 1_000, "m": 60_000, "h": 3_600_000}[match.group(2)]


def remote_spec(remote: dict[str, Any]) -> RemoteSpec:
    """A validated `remote:` block as a RemoteSpec."""
    auth = remote.get("auth")
    return RemoteSpec(
        protocol=remote.get("protocol"),  # type: ignore[arg-type]  # checked by the schema
        headers=string_map(remote.get("headers")),
        card=remote["card"] if isinstance(remote.get("card"), str) else None,
        url=remote["url"] if isinstance(remote.get("url"), str) else None,
        tool=remote["tool"] if isinstance(remote.get("tool"), str) else None,
        bearer=auth["bearer"] if isinstance(auth, dict) and isinstance(auth.get("bearer"), str) else None,
        timeout_ms=parse_duration(remote["timeout"]) if isinstance(remote.get("timeout"), str) else None,
    )


def string_map(value: Any) -> dict[str, str]:
    return {str(k): str(v) for k, v in value.items()} if isinstance(value, dict) else {}


def server_spec(name: str, server: dict[str, Any]) -> McpServerSpec:
    if isinstance(server.get("url"), str):
        return McpServerSpec(name=name, transport="http", url=server["url"], headers=string_map(server.get("headers")))
    return McpServerSpec(
        name=name,
        transport="stdio",
        command=str(server.get("command")),
        args=[str(a) for a in server.get("args") or []],
        env=string_map(server.get("env")),
    )


def skill_front_matter(text: str) -> dict[str, str]:
    """Name and description from a SKILL.md front matter block, if it has one."""
    match = re.match(r"^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)", text)
    if not match:
        return {}
    parsed = parse_yaml(match.group(1))
    if parsed.diagnostics or not isinstance(parsed.value, dict):
        return {}
    return {key: parsed.value[key] for key in ("name", "description") if isinstance(parsed.value.get(key), str)}


def _normalise_match(match: Any) -> Match | None:
    if not isinstance(match, dict):
        return None
    out = Match()
    for key, attr in (
        ("tool", "tool"),
        ("mcp", "mcp"),
        ("skill", "skill"),
        ("memory", "memory"),
        ("knowledge", "knowledge"),
        ("from", "from_"),
        ("to", "to"),
        ("component", "component"),
        ("media", "media"),
        ("path", "path"),
        ("host", "host"),
    ):
        value = match.get(key)
        if isinstance(value, str):
            setattr(out, attr, [value])
        elif isinstance(value, list):
            setattr(out, attr, [str(v) for v in value])
    out.access = match.get("access") if match.get("access") in ("read", "write") else None
    return out


def handler_entry(entry: dict[str, Any], source: str) -> HandlerEntry:
    """A hook or guard entry as written (not a guard set reference)."""
    config = entry.get("with")
    return HandlerEntry(
        handler=str(entry.get("handler")),
        with_=config if isinstance(config, dict) else {},
        source=source,
        match=_normalise_match(entry.get("match")),
        **conditional(entry),
    )
