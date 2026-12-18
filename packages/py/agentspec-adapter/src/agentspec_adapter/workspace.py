"""The emulated workspace guard (agent/v1 §6.6): a session's root, its boundaries, and the check on every tool call."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from typing import Any, Literal
from urllib.parse import urlsplit

from agentspec import normalize_path, path_allowed, url_allowed, url_host

from .policy import Decision
from .types import JsonSchema, WorkspaceSpec

Access = Literal["read", "write"]


@dataclass(frozen=True, slots=True)
class ToolArguments:
    """Which arguments of a tool are paths (read or written) and which are URLs."""

    paths: dict[str, Access] = field(default_factory=dict)
    urls: tuple[str, ...] = ()
    #: The tool reaches files or the network in ways its arguments do not show (a shell, say).
    #: While a `required` workspace applies, the emulated guard denies it.
    unbounded: bool = False


@dataclass(frozen=True, slots=True)
class PathTarget:
    #: Relative to the workspace root, or the argument as given when it lies outside the root.
    path: str
    access: Access
    outside: bool = False


@dataclass(slots=True)
class CallTargets:
    """What one tool call touches, as the workspace guard and `match.path` / `match.host` see it."""

    paths: list[PathTarget] = field(default_factory=list)
    urls: list[str] = field(default_factory=list)


def workspace_spec(workspace: dict[str, Any]) -> WorkspaceSpec:
    """A validated `workspace` block (an agent's, or a crew's `overrides.workspace`) with its defaults applied."""

    def globs(value: Any, fallback: list[str]) -> list[str]:
        return [str(v) for v in value] if isinstance(value, list) else fallback

    network = workspace.get("network") if isinstance(workspace.get("network"), dict) else {}
    return WorkspaceSpec(
        cwd=workspace["cwd"] if isinstance(workspace.get("cwd"), str) else ".",
        read=globs(workspace.get("read"), ["**"]),
        write=globs(workspace.get("write"), []),
        deny=globs(workspace.get("deny"), []),
        allow=globs(network.get("allow"), []),
        enforce="best_effort" if workspace.get("enforce") == "best_effort" else "required",
    )


def arguments_of(parameters: JsonSchema) -> ToolArguments:
    """The path and URL arguments a function tool's JSON Schema declares.

    Top-level string properties (or arrays of strings) with `format: path` (read, or written
    when the property says `x-access: write`) and with `format: uri`.
    """
    properties = parameters.get("properties")
    if not isinstance(properties, dict):
        return ToolArguments()
    paths: dict[str, Access] = {}
    urls: list[str] = []
    for name, raw in properties.items():
        if not isinstance(raw, dict):
            continue
        schema = raw["items"] if raw.get("type") == "array" and isinstance(raw.get("items"), dict) else raw
        if schema.get("format") == "path":
            paths[name] = "write" if "write" in (raw.get("x-access"), schema.get("x-access")) else "read"
        elif schema.get("format") == "uri":
            urls.append(name)
    return ToolArguments(paths, tuple(urls))


def _strings(value: Any) -> list[str]:
    if isinstance(value, str):
        return [value]
    return [v for v in value if isinstance(v, str)] if isinstance(value, list) else []


def _real_path(path: str) -> str:
    """The nearest existing ancestor of `path`, with symbolic links resolved, plus the part below it."""
    existing = path
    while not os.path.exists(existing) and os.path.dirname(existing) != existing:
        existing = os.path.dirname(existing)
    try:
        return os.path.normpath(os.path.join(os.path.realpath(existing), os.path.relpath(path, existing)))
    except (OSError, ValueError):
        return path


def _inside(root: str, path: str) -> bool:
    rel = os.path.relpath(path, root)
    return rel == "." or (not rel.startswith(f"..{os.sep}") and rel != ".." and not os.path.isabs(rel))


def _deepest_cwd(root: str, boundaries: list[WorkspaceSpec]) -> str:
    """The session's working directory: the most specific `cwd` among the boundaries.

    A crew or parent's narrower `cwd` takes effect even when the agent's own workspace also
    sets one (a crew can narrow a member's `cwd`, never widen it, agent/v1 §6.6). Ties
    (including no boundary setting one at all) favour the later, more specific grant.
    """
    deepest = root
    depth = 0
    for b in boundaries:
        candidate = os.path.normpath(os.path.join(root, normalize_path(b.cwd) or "."))
        rel = os.path.relpath(candidate, root)
        candidate_depth = 0 if rel == "." else len(rel.split(os.sep))
        if candidate_depth >= depth:
            deepest = candidate
            depth = candidate_depth
    return deepest


class WorkspaceGuard:
    """A workspace as one session enforces it.

    A root the host provides, the agent's own boundary and any boundaries its parent or crew
    grants (the effective boundary is their intersection), checked on every tool call before the
    agent's own guards (agent/v1 §6.6).
    """

    def __init__(self, root: str | os.PathLike[str], boundaries: list[WorkspaceSpec]) -> None:
        self.root = os.path.abspath(root)
        self._real_root = _real_path(self.root)
        self.boundaries = boundaries
        #: `required` when any boundary requires it.
        self.required = any(b.enforce == "required" for b in boundaries)
        self.cwd = _deepest_cwd(self.root, boundaries)

    def targets(self, args: dict[str, Any], described: ToolArguments | None) -> CallTargets:
        """The paths and URLs a call's arguments name, by the tool's ToolArguments."""
        out = CallTargets()
        if described is None:
            return out
        for name, access in described.paths.items():
            for value in _strings(args.get(name)):
                absolute = os.path.normpath(os.path.join(self.cwd, value))
                real = _real_path(absolute)
                if not _inside(self.root, absolute) or not _inside(self._real_root, real):
                    out.paths.append(PathTarget(value, access, outside=True))
                else:
                    rel = os.path.relpath(real, self._real_root)
                    out.paths.append(PathTarget("" if rel == "." else rel.replace(os.sep, "/"), access))
        for name in described.urls:
            out.urls.extend(_strings(args.get(name)))
        return out

    def check(self, tool: str, targets: CallTargets, described: ToolArguments | None) -> Decision | None:
        """The guard's verdict on a tool call: a deny with its reason, or None to let the agent's own guards decide."""
        if not self.boundaries:
            return None

        def deny(reason: str) -> Decision:
            return Decision("deny", f"workspace: {reason}")

        if described is not None and described.unbounded and self.required:
            return deny(f"{tool} reaches files or the network in ways the workspace guard cannot check")
        for target in targets.paths:
            if target.outside:
                return deny(f"{target.path} is outside the workspace")
            for b in self.boundaries:
                if not path_allowed(b.read, b.write, b.deny, target.path, target.access):
                    return deny(f"{target.access} of {target.path or '.'} is not allowed")
        for url in targets.urls:
            host = url_host(url)
            if host is None:
                return deny(f"{url} is not an http(s) or ws(s) URL")
            for b in self.boundaries:
                if not url_allowed(b.allow, url):
                    return deny(f"{_host_label(url, host)} is not on the network allow-list")
        return None

    def allows_url(self, url: str) -> bool:
        """Whether the workspace lets an agent reach a URL (a remote MCP server, a remote agent)."""
        return all(url_allowed(b.allow, url) for b in self.boundaries)


def _host_label(url: str, host: tuple[str, int]) -> str:
    """WHATWG URL's `host`: the hostname, plus the port when the URL gives a non-default one."""
    defaults = {"http": 80, "https": 443, "ws": 80, "wss": 443}
    return host[0] if host[1] == defaults.get(urlsplit(url).scheme.lower()) else f"{host[0]}:{host[1]}"
