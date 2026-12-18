"""Workspace boundaries (agent/v1 §6.6): `cwd` containment, path globs and the network allow-list."""

from __future__ import annotations

import re
from typing import Any, Literal, TypeAlias
from urllib.parse import urlsplit

from .diagnostics import Diagnostic
from .locations import is_object, pointer

#: A path access a workspace bounds.
Access: TypeAlias = Literal["read", "write"]

_DRIVE = re.compile(r"^[A-Za-z]:")


def normalize_path(path: str) -> str | None:
    """A relative path with `.`, `..` and empty segments resolved, or None when it climbs above its start. `''` is the start itself."""
    out: list[str] = []
    for segment in path.split("/"):
        if segment in ("", "."):
            continue
        if segment == "..":
            if not out:
                return None
            out.pop()
        else:
            out.append(segment)
    return "/".join(out)


def cwd_problem(cwd: str) -> str | None:
    """Why a workspace `cwd` is invalid, or None when it is fine.

    Like a `file:` path (agent/v1 §9.5) it is relative and `/`-separated, and once `.` and `..`
    are resolved it must stay inside the root; unlike one it may name the root itself (`./`).
    """
    if cwd.startswith(("/", "\\", "~")) or _DRIVE.match(cwd):
        return "must be relative to the workspace root, not absolute or ~"
    if "\\" in cwd:
        return "must use / separators"
    if normalize_path(cwd) is None:
        return "leaves the workspace root"
    return None


def path_glob_problem(glob: str) -> str | None:
    """Why a workspace path glob is malformed, or None when it is fine."""
    if glob.startswith(("/", "~")) or _DRIVE.match(glob):
        return "must be relative to the workspace root, not absolute or ~"
    if "\\" in glob:
        return "must use / separators"
    for segment in glob.split("/"):
        if segment == "":
            return "must not have empty segments (a leading, trailing or doubled /)"
        if segment in (".", ".."):
            return "must not have . or .. segments"
        if segment != "**" and "**" in segment:
            return "** must be a whole segment"
    return None


def _segment_match(glob: str, segment: str) -> bool:
    pattern = "".join("[^/]*" if c == "*" else "[^/]" if c == "?" else re.escape(c) for c in glob)
    return re.fullmatch(pattern, segment, re.DOTALL) is not None


def _match_segments(glob: list[str], gi: int, path: list[str], pi: int) -> bool:
    if gi == len(glob):
        return pi == len(path)
    if glob[gi] == "**":
        return any(_match_segments(glob, gi + 1, path, k) for k in range(pi, len(path) + 1))
    return pi < len(path) and _segment_match(glob[gi], path[pi]) and _match_segments(glob, gi + 1, path, pi + 1)


def path_glob_match(glob: str, path: str) -> bool:
    """Whether a workspace path glob matches a normalised path relative to the root (`''` is the root).

    `*` and `?` stay within one segment; `**` is zero or more whole segments, so `src/**`
    matches `src` and everything below it. Dot files are not special.
    """
    return _match_segments(glob.split("/"), 0, [] if path == "" else path.split("/"), 0)


def path_allowed(read: list[str], write: list[str], deny: list[str], path: str, access: Access) -> bool:
    """What a workspace says about one path relative to the root.

    `deny` wins over `write` and `read`; a write needs a `write` glob, a read a `read` or `write` glob.
    """

    def any_of(globs: list[str]) -> bool:
        return any(path_glob_match(g, path) for g in globs)

    if any_of(deny):
        return False
    if access == "write":
        return any_of(write)
    return any_of(read) or any_of(write)


_DEFAULT_PORTS = {"http": 80, "https": 443, "ws": 80, "wss": 443}
_HOST_PATTERN = re.compile(r"^(\[[^\]]+\]|[^:]+)(?::(\d+))?$")


def host_match(pattern: str, host: str, port: int | None) -> bool:
    """Whether a `network.allow` host pattern (`host`, `*.host`, `[v6]`, each with an optional `:port`) admits a host and port."""
    match = _HOST_PATTERN.match(pattern.lower())
    if not match:
        return False
    name, want_port = match.group(1), match.group(2)
    if want_port is not None and int(want_port) != port:
        return False
    actual = host.lower()
    if name.startswith("*."):
        return actual.endswith(name[1:]) and len(actual) > len(name) - 1
    return actual == name


def url_host(value: str) -> tuple[str, int] | None:
    """The host and effective port of a URL, or None when it is not an http(s) or ws(s) URL.

    IPv6 hosts keep their brackets, as WHATWG URL's `hostname` does.
    """
    try:
        parts = urlsplit(value)
        explicit = parts.port
    except ValueError:
        return None
    scheme = parts.scheme.lower()
    netloc = parts.netloc.rsplit("@", 1)[-1]
    host = netloc[: netloc.find("]") + 1] if netloc.startswith("[") else netloc.split(":", 1)[0]
    port = explicit if explicit is not None else _DEFAULT_PORTS.get(scheme)
    if scheme not in _DEFAULT_PORTS or port is None or host == "":
        return None
    return host.lower(), port


def url_allowed(allow: list[str], value: str) -> bool:
    """Whether a URL's host is on a `network.allow` list. Anything that is not an http(s) or ws(s) URL is not."""
    target = url_host(value)
    return target is not None and any(host_match(p, target[0], target[1]) for p in allow)


def workspace_diagnostics(workspace: Any, at: list[str | int]) -> list[Diagnostic]:
    """Check a `workspace` block (an agent's, or a crew member's `overrides.workspace`): its `cwd` and path globs."""
    out: list[Diagnostic] = []
    if not is_object(workspace):
        return out
    cwd = workspace.get("cwd")
    if isinstance(cwd, str):
        problem = cwd_problem(cwd)
        if problem:
            out.append(Diagnostic("workspace-escape", pointer([*at, "cwd"]), f'cwd "{cwd}" {problem}'))
    for key in ("read", "write", "deny"):
        globs = workspace.get(key)
        if not isinstance(globs, list):
            continue
        for i, glob in enumerate(globs):
            if not isinstance(glob, str):
                continue
            problem = path_glob_problem(glob)
            if problem:
                out.append(Diagnostic("workspace-glob", pointer([*at, key, i]), f'path glob "{glob}" {problem}'))
    return out


def egress_diagnostics(doc: dict[str, Any]) -> list[Diagnostic]:
    """An agent's remote endpoints (remote MCP servers and remote agent tools) whose hosts its
    `workspace.network.allow` does not list: a runtime could never connect to them."""
    workspace = doc.get("workspace")
    if not is_object(workspace):
        return []
    network = workspace.get("network") if is_object(workspace.get("network")) else {}
    allow = (
        [h for h in network.get("allow") or [] if isinstance(h, str)] if isinstance(network.get("allow"), list) else []
    )
    out: list[Diagnostic] = []

    def check(url: Any, at: list[str | int], what: str) -> None:
        if not isinstance(url, str) or "${" in url or url_allowed(allow, url):
            return
        out.append(Diagnostic("workspace-egress", pointer(at), f"{what} at {url} is not on workspace.network.allow"))

    if is_object(doc.get("mcp")):
        for name, server in doc["mcp"].items():
            if is_object(server):
                check(server.get("url"), ["mcp", name, "url"], f'MCP server "{name}"')
    if is_object(doc.get("tools")):
        for name, tool in doc["tools"].items():
            if not is_object(tool) or not is_object(tool.get("remote")):
                continue
            for key in ("card", "url"):
                check(tool["remote"].get(key), ["tools", name, "remote", key], f'remote agent "{name}"')
    return out


def override_diagnostics(doc: dict[str, Any]) -> list[Diagnostic]:
    """Crew members' and templates' `overrides.workspace`: well-formed, and only on local members (a remote agent is never changed)."""
    out: list[Diagnostic] = []
    for section in ("members", "templates"):
        entries = doc.get(section)
        if not is_object(entries):
            continue
        for name, entry in entries.items():
            if not is_object(entry) or not is_object(entry.get("overrides")) or "workspace" not in entry["overrides"]:
                continue
            at: list[str | int] = [section, name, "overrides", "workspace"]
            if "remote" in entry:
                out.append(
                    Diagnostic(
                        "member-override",
                        pointer(at),
                        "overrides never change a remote agent; its workspace is its owner's",
                    )
                )
            else:
                out.extend(workspace_diagnostics(entry["overrides"]["workspace"], at))
    return out
