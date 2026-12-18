"""Port of test/crew-nested.test.ts."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from crewcompose import DirectoryRegistry, ValidationResult, create_lock, validate_crew
from crewcompose.nested import pointer_values
from helpers import ROOT, at, codes

registry = DirectoryRegistry(ROOT / "registry", default_registry="crewcompose")
REVIEW = {"pattern": "review@1", "review": {"generator": "a", "critic": "b"}}


def loop(body: Any = REVIEW) -> dict[str, Any]:
    """A loop@1 crew whose body is a nested review@1 (or what is given)."""
    return {
        "spec": "crew/v1",
        "name": "nested",
        "pattern": "loop@1",
        "members": {"a": {"agent": "file:./a.yaml"}, "b": {"agent": "file:./b.yaml"}},
        "loop": {"max_iterations": 2, "until": {"decision": "pass"}, "body": body},
    }


def parallel(branches: list[dict[str, Any]], **extra: Any) -> dict[str, Any]:
    return {
        "spec": "crew/v1",
        "name": "nested-parallel",
        "pattern": "parallel@1",
        "members": {"a": {"agent": "file:./a.yaml"}, "b": {"agent": "file:./b.yaml"}},
        "parallel": {"branches": branches},
        **extra,
    }


@pytest.fixture
def crew_dir(temp_dir: Callable[..., Path]) -> Path:
    return temp_dir(
        {"a.yaml": "spec: agent/v1\nname: a\nprompt: A.\n", "b.yaml": "spec: agent/v1\nname: b\nprompt: B.\n"}
    )


def check(doc: Any, directory: Path) -> ValidationResult:
    return validate_crew(doc, base_dir=directory, registry=registry)


def test_reads_values_at_pointers_with_wildcards() -> None:
    block = {"branches": [{"run": "a"}, {"run": {"pattern": "x"}}], "gather": {"member": "c"}}
    assert pointer_values(block, "/branches/*/run") == [("/branches/0/run", "a"), ("/branches/1/run", {"pattern": "x"})]
    assert pointer_values(block, "gather") == [("/gather", {"member": "c"})]
    assert pointer_values(block, "/nope/*") == []


def test_accepts_a_nested_pattern_and_reports_it(crew_dir: Path) -> None:
    result = check(loop(), crew_dir)
    assert result.diagnostics == []
    assert result.pattern is not None and result.pattern.id == "loop"
    assert list(result.nested or {}) == ["review@1"]


def test_accepts_a_member_in_place_of_a_nested_pattern(crew_dir: Path) -> None:
    assert check(loop("a"), crew_dir).diagnostics == []


def test_accepts_hooks_on_nested_patterns_events(crew_dir: Path) -> None:
    doc = parallel(
        [
            {"key": "x", "run": "a"},
            {"key": "y", "run": {"pattern": "loop@1", "loop": {"max_iterations": 2, "body": "b"}}},
        ],
        hooks={"on_iteration_end": [{"handler": "audit-log"}]},
    )
    assert check(doc, crew_dir).diagnostics == []


@pytest.mark.parametrize(
    ("doc", "code", "pointer"),
    [
        (
            loop({"pattern": "review@1", "review": {"generator": "a", "critic": "nobody"}}),
            "unknown-member",
            "/loop/body/review/critic",
        ),
        (
            parallel([{"key": "x", "run": "a"}, {"key": "y", "run": "nobody"}]),
            "unknown-member",
            "/parallel/branches/1/run",
        ),
        (loop({"pattern": "review@1", "review": {"generator": "a"}}), "pattern-block", "/loop/body/review"),
        (loop({"pattern": "review@1"}), "pattern-block", "/loop/body"),
        (loop({**REVIEW, "extra": 1}), "unknown-key", "/loop/body/extra"),
        (loop({"pattern": "nope@1", "nope": {}}), "pattern-unresolved", "/loop/body/pattern"),
        (loop({"pattern": "agent://crewcompose/security-reviewer@1"}), "reference-kind", "/loop/body/pattern"),
    ],
    ids=[
        "unknown member in a nested block",
        "unknown member at a * pointer",
        "nested block fails its schema",
        "missing required nested block",
        "unknown key in a nested pattern",
        "nested pattern does not resolve",
        "nested reference of the wrong kind",
    ],
)
def test_rejects(doc: dict[str, Any], code: str, pointer: str, crew_dir: Path) -> None:
    result = check(doc, crew_dir)
    assert code in codes(result), result.diagnostics
    assert pointer in at(result, code), result.diagnostics


def test_locks_nested_patterns_with_the_crew(crew_dir: Path) -> None:
    result = create_lock(loop(), base_dir=crew_dir, registry=registry)
    assert result.diagnostics == []
    assert sorted(result.lock.references) == ["file:./a.yaml", "file:./b.yaml", "loop@1", "review@1"]
    assert result.lock.references["review@1"].kind == "pattern"
