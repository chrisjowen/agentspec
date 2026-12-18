"""Port of test/crew.test.ts."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from crewcompose import (
    DirectoryRegistry,
    MemoryRegistry,
    ValidationResult,
    create_lock,
    parse_handler_catalog,
    parse_lock,
    parse_yaml,
    serialize_lock,
    validate_agent,
    validate_crew,
    validate_document,
)
from helpers import REMOVE, ROOT, agent, at, codes

registry = DirectoryRegistry(ROOT / "registry", default_registry="crewcompose")
_catalog = parse_handler_catalog(parse_yaml((ROOT / "examples/handlers.yaml").read_text("utf-8")).value).catalog
assert _catalog is not None
handlers = _catalog

COMMITTEE: dict[str, Any] = {"rounds": 1, "vote": {"options": ["approve", "reject"]}}


def crew(extra: dict[str, Any] | None = None) -> dict[str, Any]:
    """The smallest valid crew, plus overrides; an override of REMOVE removes the key."""
    doc: dict[str, Any] = {
        "spec": "crew/v1",
        "name": "test-crew",
        "pattern": "committee@1",
        "members": {
            "a": {"agent": "file:./a.yaml"},
            "b": {"agent": "file:./b.yaml"},
        },
        "committee": COMMITTEE,
        **(extra or {}),
    }
    return {k: v for k, v in doc.items() if v is not REMOVE}


@pytest.fixture
def crew_dir(temp_dir: Callable[..., Path]) -> Path:
    return temp_dir(
        {"a.yaml": "spec: agent/v1\nname: a\nprompt: A.\n", "b.yaml": "spec: agent/v1\nname: b\nprompt: B.\n"}
    )


def check(doc: Any, directory: Path) -> ValidationResult:
    return validate_crew(doc, base_dir=directory, registry=registry, handlers=handlers)


HTTP = {"protocol": "http", "url": "https://x.example"}


class TestCrew:
    def test_accepts_the_smallest_crew(self, crew_dir: Path) -> None:
        result = check(crew(), crew_dir)
        assert result.diagnostics == []
        assert result.pattern is not None
        assert result.pattern.id == "committee"
        assert result.pattern.block == "committee"

    def test_validates_crews_through_validate_document_by_their_spec(self, crew_dir: Path) -> None:
        assert validate_document(crew(), base_dir=crew_dir, registry=registry).diagnostics == []

    INVALID: list[tuple[str, dict[str, Any], str, str]] = [
        ("a wrong spec version", crew({"spec": "crew/v2"}), "schema", "/spec"),
        ("no members", crew({"members": {}}), "schema", "/members"),
        (
            "a reserved member name",
            crew({"members": {"coordinator": {"agent": "file:./a.yaml"}}}),
            "schema",
            "/members/coordinator",
        ),
        ("a member with neither agent nor remote", crew({"members": {"a": {"role": "x"}}}), "schema", "/members/a"),
        (
            "a member with both agent and remote",
            crew({"members": {"a": {"agent": "file:./a.yaml", "remote": HTTP}}}),
            "schema",
            "/members/a",
        ),
        (
            "an agent reference of the wrong kind",
            crew({"members": {"a": {"agent": "skills://acme/x"}}}),
            "reference-kind",
            "/members/a/agent",
        ),
        (
            "a missing member file",
            crew({"members": {"a": {"agent": "file:./nope.yaml"}}}),
            "file-not-found",
            "/members/a/agent",
        ),
        (
            "a member file outside the crew",
            crew({"members": {"a": {"agent": "file:../a.yaml"}}}),
            "file-escape",
            "/members/a/agent",
        ),
        (
            "an a2a remote without a card",
            crew({"members": {"a": {"remote": {"protocol": "a2a", "url": "https://x.example"}}}}),
            "schema",
            "/members/a/remote",
        ),
        (
            "an mcp remote without a tool",
            crew({"members": {"a": {"remote": {"protocol": "mcp", "url": "https://x.example"}}}}),
            "schema",
            "/members/a/remote",
        ),
        (
            "an unknown protocol",
            crew({"members": {"a": {"remote": {"protocol": "grpc", "url": "https://x.example"}}}}),
            "schema",
            "/members/a/remote/protocol",
        ),
        (
            "a malformed timeout",
            crew({"members": {"a": {"remote": {**HTTP, "timeout": "5 minutes"}}}}),
            "schema",
            "/members/a/remote/timeout",
        ),
        (
            "params for a remote member",
            crew({"members": {"a": {"remote": HTTP, "params": {"x": 1}}}}),
            "member-override",
            "/members/a/params",
        ),
        (
            "a prompt_append for a remote member",
            crew({"members": {"a": {"remote": HTTP, "overrides": {"prompt_append": "Be brief."}}}}),
            "member-override",
            "/members/a/overrides/prompt_append",
        ),
        (
            "a literal bearer token",
            crew({"members": {"a": {"remote": {**HTTP, "auth": {"bearer": "hunter2"}}}}}),
            "literal-secret",
            "/members/a/remote/auth/bearer",
        ),
        (
            "a literal credential header",
            crew({"members": {"a": {"remote": {**HTTP, "headers": {"X-Api-Key": "hunter2"}}}}}),
            "literal-secret",
            "/members/a/remote/headers/X-Api-Key",
        ),
        ("an unresolvable pattern", crew({"pattern": "debate@1"}), "pattern-unresolved", "/pattern"),
        (
            "a pattern reference of the wrong kind",
            crew({"pattern": "ext://crewcompose/persona@1"}),
            "reference-kind",
            "/pattern",
        ),
        (
            "a block that fails the pattern schema",
            crew({"committee": {"rounds": 0}}),
            "pattern-block",
            "/committee/rounds",
        ),
        (
            "a missing required block",
            crew({"pattern": "orchestrator@1", "committee": REMOVE}),
            "pattern-block",
            "",
        ),
        (
            "a block field naming no member",
            crew({"committee": {**COMMITTEE, "voters": ["a", "c"]}}),
            "unknown-member",
            "/committee/voters/1",
        ),
        (
            "a report_by naming no member",
            crew({"outcome": {"by": "vote", "report_by": "c"}}),
            "unknown-member",
            "/outcome/report_by",
        ),
        ("a judge naming no member", crew({"outcome": {"by": "judge:c"}}), "unknown-member", "/outcome/by"),
        (
            "an outcome the pattern does not support",
            crew({"outcome": {"by": "lead"}}),
            "pattern-block",
            "/outcome/by",
        ),
        ("a malformed outcome", crew({"outcome": {"by": "consensus"}}), "schema", "/outcome/by"),
        ("an unknown top-level key", crew({"comittee": {}}), "unknown-key", "/comittee"),
        ("another pattern's block", crew({"orchestrator": {"lead": "a"}}), "unknown-key", "/orchestrator"),
        (
            "an agent/v1 event",
            crew({"hooks": {"before_tool_call": [{"handler": "audit-log"}]}}),
            "unknown-event",
            "/hooks/before_tool_call",
        ),
        (
            "an agent/v1 match key",
            crew({"guards": {"before_message": [{"handler": "deny-on", "match": {"tool": "x"}}]}}),
            "schema",
            "/guards/before_message/0/match/tool",
        ),
        (
            "an unknown handler",
            crew({"guards": {"before_message": [{"handler": "nope"}]}}),
            "unknown-handler",
            "/guards/before_message/0/handler",
        ),
        (
            "a hook-only handler as a guard",
            crew({"guards": {"before_message": [{"handler": "audit-log"}]}}),
            "handler-kind",
            "/guards/before_message/0/handler",
        ),
        ("a malformed limit", crew({"limits": {"budget_usd": 0}}), "schema", "/limits/budget_usd"),
    ]

    @pytest.mark.parametrize(("doc", "code", "ptr"), [c[1:] for c in INVALID], ids=[c[0] for c in INVALID])
    def test_rejects(self, crew_dir: Path, doc: dict[str, Any], code: str, ptr: str) -> None:
        result = check(doc, crew_dir)
        assert result.valid is False
        assert ptr in at(result, code), f'expected [{code}] at "{ptr}", got {result.diagnostics}'

    def test_accepts_every_kind_of_remote_member_with_secrets_as_placeholders(self, crew_dir: Path) -> None:
        result = check(
            crew(
                {
                    "members": {
                        "a": {"agent": "file:./a.yaml"},
                        "b": {
                            "remote": {
                                "protocol": "a2a",
                                "card": "https://x.example/.well-known/agent-card.json",
                                "auth": {"bearer": "${secret:B_TOKEN}"},
                                "timeout": "30s",
                            }
                        },
                        "c": {
                            "remote": {
                                "protocol": "mcp",
                                "url": "https://x.example/mcp",
                                "tool": "research",
                                "headers": {"Authorization": "Bearer ${secret:C_TOKEN}"},
                            }
                        },
                        "d": {
                            "remote": {"protocol": "http", "url": "https://x.example/run"},
                            "overrides": {"visibility": "none"},
                        },
                    }
                }
            ),
            crew_dir,
        )
        assert result.diagnostics == []

    def test_adds_the_events_a_pattern_declares(self, crew_dir: Path) -> None:
        reg = MemoryRegistry(
            {
                "pattern://acme/debate": {
                    "1.0.0": {
                        "pattern.yaml": "spec: pattern/v1\nid: debate\nversion: 1.0.0\nblock: debate\nschema: { type: object }\nevents: [{ name: on_rebuttal }]\n"
                    },
                },
            },
            default_registry="acme",
        )
        doc = crew(
            {
                "pattern": "debate@1",
                "committee": REMOVE,
                "debate": {},
                "hooks": {"on_rebuttal": [{"handler": "audit-log"}]},
            }
        )
        result = validate_crew(doc, base_dir=crew_dir, registry=reg, handlers=handlers)
        assert result.diagnostics == []
        assert result.pattern is not None
        assert result.pattern.events == ["on_rebuttal"]

    def test_rejects_a_pattern_manifest_that_is_invalid_or_claims_a_core_key(self, crew_dir: Path) -> None:
        reg = MemoryRegistry(
            {
                "pattern://acme/bad": {
                    "1.0.0": {"pattern.yaml": "spec: pattern/v1\nid: bad\nversion: 1.0.0\nblock: members\nschema: {}\n"}
                },
                "pattern://acme/worse": {"1.0.0": {"pattern.yaml": "spec: pattern/v1\nid: worse\nversion: 1.0.0\n"}},
                "pattern://acme/other": {
                    "1.0.0": {
                        "pattern.yaml": "spec: pattern/v1\nid: different\nversion: 1.0.0\nblock: other\nschema: {}\n"
                    }
                },
            }
        )
        for ref in ("pattern://acme/bad@1", "pattern://acme/worse@1", "pattern://acme/other@1"):
            result = validate_crew(crew({"pattern": ref, "committee": REMOVE}), base_dir=crew_dir, registry=reg)
            assert codes(result) == ["pattern-invalid"], f"{ref}: {result.diagnostics}"

    def test_locks_the_pattern_and_member_agents_registry_and_file_alike(self, crew_dir: Path) -> None:
        doc = crew(
            {"members": {"a": {"agent": "file:./a.yaml"}, "s": {"agent": "agent://crewcompose/security-reviewer@1"}}}
        )
        locked = create_lock(doc, base_dir=crew_dir, registry=registry)
        assert locked.diagnostics == []
        lock = locked.lock
        assert lock.spec == "crew/v1"
        assert sorted(lock.references) == ["agent://crewcompose/security-reviewer@1", "committee@1", "file:./a.yaml"]
        assert lock.references["committee@1"].kind == "pattern"
        assert lock.references["agent://crewcompose/security-reviewer@1"].version == "1.0.0"
        assert parse_lock(serialize_lock(lock)) == lock


REMOTE = {"protocol": "a2a", "card": "https://x.example/.well-known/agent-card.json"}


class TestAgentRemoteAgentTools:
    def test_accepts_a_remote_agent_tool(self) -> None:
        result = validate_agent(
            agent(tools={"research": {"type": "agent", "description": "Deep research.", "remote": REMOTE}})
        )
        assert result.diagnostics == []

    INVALID: list[tuple[str, dict[str, Any], str, str]] = [
        (
            "a remote tool without a description",
            {"research": {"type": "agent", "remote": REMOTE}},
            "schema",
            "/tools/research",
        ),
        (
            "a tool with both ref and remote",
            {"research": {"type": "agent", "description": "x", "ref": "file:./a.yaml", "remote": REMOTE}},
            "schema",
            "/tools/research",
        ),
        (
            "a remote without a protocol",
            {"research": {"type": "agent", "description": "x", "remote": {"card": REMOTE["card"]}}},
            "schema",
            "/tools/research/remote",
        ),
        (
            "a literal bearer token",
            {"research": {"type": "agent", "description": "x", "remote": {**REMOTE, "auth": {"bearer": "Bearer abc"}}}},
            "literal-secret",
            "/tools/research/remote/auth/bearer",
        ),
        (
            "a non-secret placeholder in a header",
            {
                "research": {
                    "type": "agent",
                    "description": "x",
                    "remote": {**REMOTE, "headers": {"X-Team": "${host:TEAM}"}},
                }
            },
            "invalid-secret-placeholder",
            "/tools/research/remote/headers/X-Team",
        ),
    ]

    @pytest.mark.parametrize(("tools", "code", "ptr"), [c[1:] for c in INVALID], ids=[c[0] for c in INVALID])
    def test_rejects(self, tools: dict[str, Any], code: str, ptr: str) -> None:
        result = validate_agent(agent(tools=tools))
        assert ptr in at(result, code), f'expected [{code}] at "{ptr}", got {result.diagnostics}'

    def test_still_accepts_agent_references_nowhere_in_an_agent_file(self) -> None:
        result = validate_agent(agent(skills=["agent://crewcompose/security-reviewer@1"]))
        assert codes(result) == ["reference-kind"]


def test_crew_v2_is_refused_plainly_not_read_as_an_agent() -> None:
    result = validate_document({"spec": "crew/v2", "name": "x", "pattern": "supervisor@1", "workflows": {}})
    assert result.valid is False
    assert [(d.code, d.pointer) for d in result.diagnostics] == [("schema", "/spec")]
    assert "TypeScript reference validator" in result.diagnostics[0].message
