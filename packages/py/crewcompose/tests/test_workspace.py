"""Port of test/workspace.test.ts."""

from __future__ import annotations

from typing import Any

import pytest

from crewcompose import host_match, path_allowed, path_glob_match, url_allowed, validate_agent, validate_document
from helpers import agent, at, codes

GLOBS = [
    ("**", "", True),
    ("**", "src/a/b.ts", True),
    ("src/**", "src", True),
    ("src/**", "src/deep/file.ts", True),
    ("src/**", "srcx/file.ts", False),
    ("src/*.ts", "src/a.ts", True),
    ("src/*.ts", "src/a/b.ts", False),
    ("**/.env", ".env", True),
    ("**/.env", "pkg/app/.env", True),
    ("**/*.pem", "certs/key.pem", True),
    ("package.json", "package.json", True),
    ("package.json", "sub/package.json", False),
    ("a?c", "abc", True),
    ("a?c", "a/c", False),
]


@pytest.mark.parametrize(("glob", "path", "expected"), GLOBS)
def test_path_glob(glob: str, path: str, expected: bool) -> None:
    assert path_glob_match(glob, path) is expected


def test_deny_wins_over_write_and_write_implies_read() -> None:
    read: list[str] = []
    write, deny = ["src/**"], ["**/.env"]
    assert path_allowed(read, write, deny, "src/a.ts", "write")
    assert path_allowed(read, write, deny, "src/a.ts", "read")
    assert not path_allowed(read, write, deny, "src/.env", "write")
    assert not path_allowed(read, write, deny, "README.md", "read")


def test_hosts() -> None:
    assert host_match("api.github.com", "api.github.com", 443)
    assert host_match("api.github.com", "API.GitHub.com", 443)
    assert host_match("*.npmjs.org", "registry.npmjs.org", 443)
    assert not host_match("*.npmjs.org", "npmjs.org", 443)
    assert not host_match("*.npmjs.org", "evilnpmjs.org", 443)
    assert host_match("registry.npmjs.org:443", "registry.npmjs.org", 443)
    assert not host_match("registry.npmjs.org:443", "registry.npmjs.org", 80)
    assert host_match("[::1]:8080", "[::1]", 8080)


def test_urls() -> None:
    assert url_allowed(["api.github.com"], "https://api.github.com/repos")
    assert not url_allowed(["api.github.com"], "https://evil.example/repos")
    assert url_allowed(["localhost:8080"], "http://localhost:8080/x")
    assert not url_allowed(["localhost:8080"], "http://localhost/x")
    assert not url_allowed(["**"], "file:///etc/passwd")
    assert url_allowed(["[::1]:8080"], "http://[::1]:8080/x")


WORKSPACE = {
    "cwd": "./",
    "read": ["**"],
    "write": ["src/**"],
    "deny": [".git/**", "**/.env"],
    "network": {"allow": ["api.github.com", "*.npmjs.org"]},
}


def test_accepts_a_well_formed_workspace() -> None:
    assert validate_agent(agent(workspace=WORKSPACE)).diagnostics == []


INVALID: list[tuple[str, dict[str, Any], str, str]] = [
    ("a cwd that escapes the root", {"cwd": "../elsewhere"}, "workspace-escape", "/workspace/cwd"),
    ("an absolute cwd", {"cwd": "/srv/app"}, "workspace-escape", "/workspace/cwd"),
    ("a home cwd", {"cwd": "~/app"}, "workspace-escape", "/workspace/cwd"),
    ("an absolute glob", {"write": ["/etc/**"]}, "workspace-glob", "/workspace/write/0"),
    ("a .. glob", {"read": ["src/../../x"]}, "workspace-glob", "/workspace/read/0"),
    ("a partial ** glob", {"deny": ["src**"]}, "workspace-glob", "/workspace/deny/0"),
    ("a malformed host", {"network": {"allow": ["https://api.github.com"]}}, "schema", "/workspace/network/allow/0"),
    ("an unknown enforce mode", {"enforce": "advisory"}, "schema", "/workspace/enforce"),
]


@pytest.mark.parametrize(("name", "ws", "code", "ptr"), INVALID, ids=[c[0] for c in INVALID])
def test_rejects(name: str, ws: dict[str, Any], code: str, ptr: str) -> None:
    result = validate_agent(agent(workspace=ws))
    assert ptr in at(result, code), result.diagnostics


def test_rejects_a_remote_endpoint_the_allow_list_leaves_out() -> None:
    result = validate_agent(
        agent(
            workspace={"network": {"allow": ["api.github.com"]}},
            mcp={"docs": {"url": "https://mcp.example.com/docs"}, "gh": {"url": "https://api.github.com/mcp"}},
        )
    )
    assert at(result, "workspace-egress") == ["/mcp/docs/url"]


def test_accepts_path_access_and_host_match_keys() -> None:
    guards = {
        "before_tool_call": [
            {"handler": "ask-on", "match": {"path": "migrations/**", "access": "write"}},
            {"handler": "ask-on", "match": {"host": "*.example.com"}},
        ]
    }
    assert validate_agent(agent(guards=guards)).diagnostics == []


def test_checks_a_crew_members_workspace_override() -> None:
    result = validate_document(
        {
            "spec": "crew/v1",
            "name": "c",
            "pattern": "file:./missing",
            "members": {
                "coder": {"agent": "file:./coder.yaml", "overrides": {"workspace": {"write": ["/abs"]}}},
                "far": {
                    "remote": {"protocol": "http", "url": "https://x.example"},
                    "overrides": {"workspace": {"write": ["src/**"]}},
                },
            },
        }
    )
    assert "/members/coder/overrides/workspace/write/0" in at(result, "workspace-glob"), result.diagnostics
    assert "/members/far/overrides/workspace" in at(result, "member-override"), result.diagnostics
    assert "schema" not in codes(result), result.diagnostics
