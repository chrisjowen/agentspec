"""Eval suites (EVALS_SPEC.md): the `evals` field, evals/v1 documents and the eval lock."""

from __future__ import annotations

import io
import sys
import types
from collections.abc import Callable
from pathlib import Path
from typing import Any, TextIO

import pytest

from crewcompose import (
    MemoryRegistry,
    create_lock,
    evals_field_diagnostics,
    parse_lock,
    serialize_lock,
    validate_agent,
    validate_crew,
    validate_document,
    validate_evals,
)
from crewcompose.cli import run
from helpers import REMOVE, at, codes

SUITE = """spec: evals/v1
cases:
  - id: refund
    input: Order 123 arrived broken.
    expect:
      - tool_called: { name: lookup_order }
"""

CATALOG: dict[str, Any] = {
    "llm-judge": {"kinds": ["judge"], "schema": {"type": "object", "required": ["rubric"]}},
    "audit-log": {"kinds": ["hook"]},
}


def subject(**extra: Any) -> dict[str, Any]:
    return {
        "spec": "agent/v1",
        "name": "support-desk",
        "prompt": "Help.",
        "tools": {"lookup_order": {"type": "function", "description": "Look up an order."}},
        **extra,
    }


def case(**extra: Any) -> dict[str, Any]:
    """The smallest valid case, plus overrides; an override of REMOVE removes the key."""
    doc = {"id": "a", "input": "hi", "expect": [{"text": {"contains": "hi"}}], **extra}
    return {k: v for k, v in doc.items() if v is not REMOVE}


def test_accepts_a_suite_named_in_evals(temp_dir: Callable[..., Path]) -> None:
    d = temp_dir({"evals/refunds.yaml": SUITE, "evals/dir/evals.yaml": SUITE})
    doc = subject(evals=["file:./evals/refunds.yaml", "file:./evals/dir"])
    assert validate_agent(doc, base_dir=d).diagnostics == []
    loaded = evals_field_diagnostics(doc, base_dir=d)
    assert loaded.diagnostics == []
    assert [(s.ref, s.pointer) for s in loaded.suites] == [
        ("file:./evals/refunds.yaml", "/evals/0"),
        ("file:./evals/dir", "/evals/1"),
    ]


def test_reports_a_suite_that_does_not_exist(temp_dir: Callable[..., Path]) -> None:
    result = validate_agent(subject(evals=["file:./evals/missing.yaml"]), base_dir=temp_dir())
    assert codes(result) == ["file-not-found"]
    assert at(result, "file-not-found") == ["/evals/0"]


def test_reports_a_suite_reference_of_the_wrong_kind() -> None:
    result = validate_agent(subject(evals=["skills://acme/x@1"]))
    assert at(result, "reference-kind") == ["/evals/0"]


def test_reports_a_malformed_evals_entry_only_as_a_reference(temp_dir: Callable[..., Path]) -> None:
    d = temp_dir({"bad.yaml": "spec: evals/v1\ncases: [{ id: a, input: x, expect: [{ outcome: { status: ok } }] }]\n"})
    evals = ["file:./bad.yaml", "file:./missing.yaml", "skills://x/y", "not a reference"]
    result = validate_agent(subject(evals=evals), base_dir=d)
    assert [(x.code, x.pointer) for x in result.diagnostics] == [
        ("evals-invalid", "/evals/0"),
        ("file-not-found", "/evals/1"),
        ("reference-kind", "/evals/2"),
        ("invalid-reference", "/evals/3"),
    ]
    d = temp_dir({"a.yaml": "spec: agent/v1\nname: a\nprompt: A.\n"})
    crew = {
        "spec": "crew/v1",
        "name": "test-crew",
        "pattern": "orchestrator@1",
        "members": {"a": {"agent": "file:./a.yaml"}},
        "orchestrator": {"lead": "a"},
        "evals": ["skills://x/y", "not a reference"],
    }
    diagnostics = validate_crew(crew, base_dir=d).diagnostics
    assert [(x.code, x.pointer) for x in diagnostics if x.pointer.startswith("/evals")] == [
        ("reference-kind", "/evals/0"),
        ("invalid-reference", "/evals/1"),
    ]


def test_reports_problems_inside_a_suite_at_its_evals_entry(temp_dir: Callable[..., Path]) -> None:
    suite = """spec: evals/v1
cases:
  - id: a
    input: hi
    expect:
      - outcome: { status: succeeded }
  - id: a
    input: hi
    expect:
      - text: { contains: hi }
"""
    d = temp_dir({"evals.yaml": suite})
    result = validate_agent(subject(evals=["file:./evals.yaml"]), base_dir=d)
    assert [(x.code, x.pointer, x.message) for x in result.diagnostics] == [
        (
            "evals-invalid",
            "/evals/0",
            'file:./evals.yaml:6:9 [schema] /cases/0/expect/0: "outcome" needs a crew; this suite tests an agent',
        ),
        ("evals-invalid", "/evals/0", 'file:./evals.yaml:7:9 [schema] /cases/1/id: case id "a" is used twice'),
    ]


def test_resolves_a_registry_suite_and_reports_one_without_an_evals_document() -> None:
    registry = MemoryRegistry(
        {"evals://acme/smoke": {"1.0.0": {"evals.yaml": SUITE}}, "evals://acme/empty": {"1.0.0": {"README.md": "x"}}}
    )
    ok = validate_agent(subject(evals=["evals://acme/smoke@1"]), registry=registry)
    assert ok.diagnostics == []
    bad = validate_agent(subject(evals=["evals://acme/empty@1"]), registry=registry)
    assert [(x.code, x.message) for x in bad.diagnostics] == [
        ("evals-invalid", "evals://acme/empty@1 has no evals.yaml or evals.yml or evals.json")
    ]


def test_locks_a_file_icon_but_never_eval_suites(temp_dir: Callable[..., Path]) -> None:
    d = temp_dir({"icon.svg": "<svg></svg>", "evals.yaml": SUITE})
    doc = subject(metadata={"icon": "file:./icon.svg"}, evals=["file:./evals.yaml"])
    locked = create_lock(doc, base_dir=d)
    assert locked.diagnostics == []
    assert locked.lock.spec == "agent/v1"
    assert list(locked.lock.references) == ["file:./icon.svg"]


def test_writes_the_eval_lock_of_the_suites_only(temp_dir: Callable[..., Path]) -> None:
    d = temp_dir({"icon.svg": "<svg></svg>", "evals.yaml": SUITE})
    registry = MemoryRegistry({"evals://acme/smoke": {"1.2.0": {"evals.yaml": SUITE}}})
    doc = subject(metadata={"icon": "file:./icon.svg"}, evals=["file:./evals.yaml", "evals://acme/smoke@1"])
    locked = create_lock(doc, base_dir=d, registry=registry, evals=True)
    assert locked.diagnostics == []
    assert locked.lock.spec == "evals/v1"
    assert list(locked.lock.references) == ["file:./evals.yaml", "evals://acme/smoke@1"]
    assert locked.lock.references["evals://acme/smoke@1"].kind == "evals"
    assert locked.lock.references["evals://acme/smoke@1"].version == "1.2.0"
    assert parse_lock(serialize_lock(locked.lock)).spec == "evals/v1"


def test_holds_registry_suites_to_the_eval_lock() -> None:
    registry = MemoryRegistry({"evals://acme/smoke": {"1.0.0": {"evals.yaml": SUITE}}})
    doc = subject(evals=["evals://acme/smoke@1"])
    evals_lock = create_lock(doc, registry=registry, evals=True).lock
    changed = MemoryRegistry({"evals://acme/smoke": {"1.0.0": {"evals.yaml": SUITE + "description: changed\n"}}})
    result = validate_agent(doc, registry=changed, evals_lock=evals_lock)
    assert at(result, "integrity-mismatch") == ["/evals/0"]


def test_validates_a_standalone_evals_document_by_its_spec() -> None:
    assert validate_document({"spec": "evals/v1", "cases": [case()]}).diagnostics == []
    result = validate_document({"spec": "evals/v1", "cases": []})
    assert at(result, "schema") == ["/cases"]


def test_checks_judge_handlers_against_the_catalogue() -> None:
    doc = {
        "spec": "evals/v1",
        "cases": [
            case(
                expect=[
                    {"judge": {"handler": "llm-judg"}},
                    {"not": {"judge": {"handler": "audit-log"}}},
                    {"all": [{"judge": {"handler": "llm-judge", "with": {}}}]},
                ]
            )
        ],
    }
    result = validate_evals(doc, handlers=CATALOG)
    assert [(d.code, d.pointer, d.message) for d in result.diagnostics] == [
        (
            "unknown-handler",
            "/cases/0/expect/0/judge/handler",
            'unknown judge handler "llm-judg" (did you mean "llm-judge"?)',
        ),
        ("handler-kind", "/cases/0/expect/1/not/judge/handler", '"audit-log" is not registered as a judge'),
        (
            "handler-with",
            "/cases/0/expect/2/all/0/judge/with",
            "must have required property 'rubric' (schema from judge \"llm-judge\")",
        ),
    ]
    assert validate_document(doc, handlers=CATALOG).handlers_checked


def test_checks_a_suite_against_its_subject() -> None:
    doc = {
        "spec": "evals/v1",
        "defaults": {"params": {"store": 3}},
        "fixtures": {"tools": {"lookup_order": {"returns": "ok"}, "refund": {"returns": "ok"}}},
        "cases": [case(input=REMOVE, starter="nope", workflow="main", fixtures={"members": {"x": {"returns": "hi"}}})],
    }
    result = validate_evals(doc, subject=subject(params={"store": {"type": "string"}}))
    assert [(d.pointer, d.message) for d in result.diagnostics] == [
        ("/cases/0/fixtures/members/x", 'the subject has no member "x"'),
        ("/cases/0/starter", 'no starter prompt has id "nope" in the subject\'s metadata'),
        ("/cases/0/workflow", 'the subject has no workflow "main"'),
        ("/defaults/params/store", 'param "store" must be string'),
        ("/fixtures/tools/refund", 'the subject has no tool "refund"'),
    ]


def test_reports_a_literal_secret_in_a_suite() -> None:
    doc = {"spec": "evals/v1", "fixtures": {"secrets": {"API_KEY": "sk-ant-" + "a" * 30}}, "cases": [case()]}
    assert "literal-secret" in codes(validate_document(doc))


def test_delegates_eval_to_the_adapter_with_its_streams(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[tuple[list[str], TextIO, TextIO]] = []

    def eval_main(argv: list[str], out: TextIO, err: TextIO) -> int:
        seen.append((argv, out, err))
        return 0

    monkeypatch.setitem(sys.modules, "crewcompose_adapter.evals", types.SimpleNamespace(eval_main=eval_main))
    out, err = io.StringIO(), io.StringIO()
    assert run(["eval", "config.yaml", "--case", "refund"], out=out, err=err) == 0
    assert seen == [(["config.yaml", "--case", "refund"], out, err)]


def test_says_eval_needs_the_adapter_package(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setitem(sys.modules, "crewcompose_adapter.evals", None)
    err = io.StringIO()
    assert run(["eval", "config.yaml"], err=err) == 2
    assert err.getvalue().startswith("crewcompose: eval needs the crewcompose-adapter package (")
