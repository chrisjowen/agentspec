"""Port of test/sources.test.ts: memory and knowledge."""

from __future__ import annotations

import json

import pytest

from crewcompose import HandlerCatalog, create_lock, generated_tools, parse_lock, serialize_lock, validate_agent
from helpers import agent, at, codes, memory_registry

CATALOG: HandlerCatalog = {
    "mem0": {
        "kinds": ["memory"],
        "schema": {"type": "object", "properties": {"collection": {"type": "string"}}, "additionalProperties": False},
    },
    "docket": {"kinds": ["memory", "knowledge"]},
    "redact-pii": {"kinds": ["guard"]},
}

KB = {"kb/knowledge.yaml": 'spec: knowledge/v1\ndocuments: ["*.md"]\n', "kb/a.md": "A"}


def test_accepts_the_blocks_their_events_and_match_keys() -> None:
    doc = agent(
        memory={
            "customer": {
                "provider": "mem0",
                "scope": "user",
                "read": "auto",
                "write": "tool",
                "retention": "180d",
                "top_k": 3,
                "with": {"collection": "desk"},
            },
            "team_notes": {"provider": "docket", "scope": "tenant", "read": "tool", "write": "none"},
        },
        knowledge={"handbook": {"provider": "docket", "search": "auto", "top_k": 5}},
        session={"durable": True, "retention": "30d"},
        guards={
            "before_memory_write": [{"handler": "redact-pii", "match": {"memory": "customer"}}],
            "after_recall": [{"handler": "redact-pii", "match": {"knowledge": "hand*"}}],
        },
    )
    assert validate_agent(doc, handlers=CATALOG).diagnostics == []


def test_accepts_a_hook_on_on_memory_forget_but_rejects_a_guard_there() -> None:
    doc = agent(
        memory={"customer": {"provider": "mem0", "scope": "user"}},
        hooks={"on_memory_forget": [{"handler": "audit-log", "match": {"memory": "customer"}}]},
        guards={"on_memory_forget": [{"handler": "redact-pii"}]},
    )
    result = validate_agent(doc)
    assert at(result, "hook-only-event") == ["/guards/on_memory_forget"]


def test_rejects_an_unknown_scope_a_bad_retention_and_a_memory_without_a_provider() -> None:
    result = validate_agent(
        agent(
            memory={
                "a": {"provider": "mem0", "scope": "world"},
                "b": {"provider": "mem0", "scope": "user", "retention": "3 days"},
                "c": {"scope": "user"},
            }
        )
    )
    assert sorted(at(result, "schema")) == ["/memory/a/scope", "/memory/b/retention", "/memory/c"]


def test_rejects_a_knowledge_source_with_both_use_and_provider() -> None:
    result = validate_agent(agent(knowledge={"kb": {"use": "knowledge://acme/policies@3", "provider": "docket"}}))
    assert at(result, "schema") == ["/knowledge/kb/provider"]


def test_accepts_knowledge_references_only_in_knowledge_use() -> None:
    wrong = validate_agent(agent(knowledge={"kb": {"use": "skills://acme/policies"}}))
    assert codes(wrong) == ["reference-kind"]
    elsewhere = validate_agent(agent(skills=["knowledge://acme/policies"]))
    assert codes(elsewhere) == ["reference-kind"]


def test_checks_a_knowledge_file_part_exists_inside_the_agent_directory(temp_dir) -> None:
    d = temp_dir(KB)
    assert validate_agent(agent(knowledge={"kb": {"use": "file:./kb"}}), base_dir=d).diagnostics == []
    missing = validate_agent(agent(knowledge={"kb": {"use": "file:./nope"}}), base_dir=d)
    assert codes(missing) == ["file-not-found"]


def test_names_the_generated_tools_and_rejects_a_collision_with_a_declared_tool() -> None:
    doc = agent(
        memory={
            "customer": {"provider": "mem0", "scope": "user", "write": "tool"},
            "quiet": {"provider": "mem0", "scope": "user", "read": "auto"},
        },
        knowledge={"policies": {"provider": "docket"}, "faq": {"provider": "docket", "search": "auto"}},
        tools={"recall_customer": {"type": "function", "description": "Mine."}},
    )
    assert [t.name for t in generated_tools(doc)] == ["recall_customer", "remember_customer", "search_policies"]
    assert at(validate_agent(doc), "schema") == ["/tools/recall_customer"]


def test_checks_providers_against_the_catalogue_name_kind_and_with() -> None:
    result = validate_agent(
        agent(
            memory={
                "a": {"provider": "mem1", "scope": "user"},
                "b": {"provider": "redact-pii", "scope": "user"},
                "c": {"provider": "mem0", "scope": "user", "with": {"collection": 7}},
            },
            knowledge={"d": {"provider": "mem0"}},
        ),
        handlers=CATALOG,
    )
    assert at(result, "unknown-provider") == ["/memory/a/provider"]
    assert 'did you mean "mem0"' in next(d for d in result.diagnostics if d.code == "unknown-provider").message
    assert sorted(at(result, "provider-kind")) == ["/knowledge/d/provider", "/memory/b/provider"]
    assert at(result, "provider-with") == ["/memory/c/with/collection"]


def test_keeps_credentials_in_a_provider_with_as_placeholders() -> None:
    bad = validate_agent(
        agent(memory={"a": {"provider": "mem0", "scope": "user", "with": {"api_key": "plain-text-key"}}})
    )
    assert at(bad, "literal-secret") == ["/memory/a/with/api_key"]
    good = validate_agent(agent(knowledge={"a": {"provider": "docket", "with": {"api_key": "${secret:DOCKET_KEY}"}}}))
    assert good.diagnostics == []


def test_rejects_an_unknown_session_key() -> None:
    result = validate_agent(agent(session={"durable": True, "store": "postgres"}))
    assert at(result, "schema") == ["/session/store"]


def test_locks_knowledge_parts_and_records_live_stores_as_live(temp_dir) -> None:
    d = temp_dir(KB)
    doc = agent(knowledge={"kb": {"use": "file:./kb"}, "handbook": {"provider": "docket"}})
    result = create_lock(doc, base_dir=d, registry=memory_registry())
    assert result.diagnostics == []
    assert result.lock.references["file:./kb"].kind == "file"
    assert {name: entry.to_json() for name, entry in result.lock.live.items()} == {
        "handbook": {"kind": "knowledge", "provider": "docket"}
    }
    assert parse_lock(serialize_lock(result.lock)) == result.lock
    plain = create_lock(agent(), base_dir=d)
    assert "live" not in plain.lock.to_json()
    assert '"live"' not in serialize_lock(plain.lock)


def test_holds_a_changed_knowledge_part_to_its_lock(temp_dir) -> None:
    doc = agent(knowledge={"kb": {"use": "file:./kb"}})
    lock = create_lock(doc, base_dir=temp_dir(KB)).lock
    changed = temp_dir({**KB, "kb/a.md": "B"})
    assert codes(validate_agent(doc, base_dir=changed, lock=lock)) == ["integrity-mismatch"]


def test_resolves_knowledge_parts_from_a_registry() -> None:
    registry = memory_registry(
        {
            "knowledge://acme/policies": {
                "3.0.1": {
                    "knowledge.yaml": 'spec: knowledge/v1\ndocuments: ["*.md"]\n',
                    "refunds.md": "Refunds take 5 days.",
                }
            }
        }
    )
    result = create_lock(agent(knowledge={"policies": {"use": "knowledge://acme/policies@3"}}), registry=registry)
    assert result.diagnostics == []
    assert result.lock.references["knowledge://acme/policies@3"].version == "3.0.1"


def test_rejects_a_malformed_live_entry() -> None:
    text = json.dumps({"lockVersion": 1, "spec": "agent/v1", "references": {}, "live": {"kb": {"kind": "memory"}}})
    with pytest.raises(ValueError, match="live entry for kb"):
        parse_lock(text)
