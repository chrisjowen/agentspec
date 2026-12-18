"""The emulated workspace guard (agent/v1 §6.6): a session's root, its boundaries, and the check on every tool call."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from typing import Any, Literal
from urllib.parse import urlsplit

from agentspec import normalize_path, path_allowed, url_allowed, url_host

from .adapter import GateDecision, ToolCallInfo
from .policy import Decision, Policy, RuntimeVerdict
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
        cwd=workspace["cwd"] if isinstance(workspace.get("cwd"), str) else None,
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


class WorkspaceGuard:
    """A workspace as one session enforces it.

    A root the host provides, the agent's own boundary and any boundaries its parent or crew
    grants (the effective boundary is their intersection), checked on every tool call before the
    agent's own guards (agent/v1 §6.6).
    """

    def __init__(self, root: str | os.PathLike[str], boundaries: list[WorkspaceSpec], cwd: str | None = None) -> None:
        """`cwd` is the session's explicit working directory (a crew or parent's
        `overrides.workspace` that wrote one), relative to `root`. Without it, the session works
        from the agent's own declared `workspace.cwd`, if any, else the root (agent/v1 §6.6: a
        crew narrows a member's `cwd` only when it says so; a sub-agent keeps its own, or its
        parent's when it declares none).
        """
        self.root = os.path.abspath(root)
        self._real_root = _real_path(self.root)
        self.boundaries = boundaries
        #: `required` when any boundary requires it.
        self.required = any(b.enforce == "required" for b in boundaries)
        own = boundaries[0].cwd if boundaries else None
        effective = cwd if cwd is not None else (own if own is not None else ".")
        self.cwd = os.path.normpath(os.path.join(self.root, normalize_path(effective) or "."))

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


@dataclass(slots=True)
class Gate:
    """Reports a session's tool calls to its policy.

    The workspace guard runs first, as a runtime layer: it reads the call's path and URL
    arguments (from a function tool's `format: path` and `format: uri` parameters, or the
    harness's description of a built-in) and its denial is final.
    """

    policy: Policy
    workspace: WorkspaceGuard
    own: dict[str, ToolArguments]
    builtins: dict[str, ToolArguments]

    def _describe(self, call: ToolCallInfo) -> ToolArguments | None:
        return (self.own.get(call.tool) if call.mcp is None else None) or self.builtins.get(call.harness_name) or self.builtins.get(call.tool)

    def _subject(self, call: ToolCallInfo, targets: CallTargets) -> dict[str, Any]:
        hosts = [h[0] for h in (url_host(u) for u in targets.urls) if h is not None]
        return {"tool": call.tool, "mcp": call.mcp, "paths": [(p.path, p.access) for p in targets.paths if not p.outside], "hosts": hosts}

    async def before(self, call: ToolCallInfo) -> GateDecision:
        described = self._describe(call)
        targets = self.workspace.targets(call.args, described)
        runtime = RuntimeVerdict("workspace", self.workspace.check(call.tool, targets, described))
        d = await self.policy.evaluate("before_tool_call", {"args": call.args}, runtime=runtime, **self._subject(call, targets))
        return GateDecision(True) if d.verdict == "allow" else GateDecision(False, d.reason or "denied")

    async def after(self, call: ToolCallInfo, result: str, is_error: bool) -> GateDecision:
        targets = self.workspace.targets(call.args, self._describe(call))
        d = await self.policy.evaluate("after_tool_call", {"args": call.args, "result": result, "is_error": is_error}, **self._subject(call, targets))
        return GateDecision(True) if d.verdict == "allow" else GateDecision(False, d.reason or "denied")
