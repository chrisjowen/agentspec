"""Port of test/examples.test.ts: the shared examples and registry at the repository root."""

from __future__ import annotations

import pytest

from crewcompose import (
    DirectoryRegistry,
    create_lock,
    parse_handler_catalog,
    parse_lock,
    parse_yaml,
    serialize_lock,
    validate_file,
)
from helpers import ROOT

registry = DirectoryRegistry(ROOT / "registry", default_registry="crewcompose")
parsed_catalog = parse_handler_catalog(parse_yaml((ROOT / "examples/handlers.yaml").read_text("utf-8")).value)
handlers = parsed_catalog.catalog

EXAMPLES = [
    "minimal",
    "reviewer",
    "persona",
    "mcp-heavy",
    "support-desk",
    "remote-tool",
    "tiered-support",
    "coder",
    "telemetry",
    "memory-desk",
    "long-researcher",
    "pr-reviewer",
    "trip-planner",
    "claims-assistant",
]
LOCKED = [name for name in EXAMPLES if (ROOT / "examples" / name / "config.lock").exists()]


def test_ships_a_valid_handler_catalogue() -> None:
    assert parsed_catalog.issues == []
    assert handlers


@pytest.mark.parametrize("name", EXAMPLES)
def test_example_is_valid(name: str) -> None:
    directory = ROOT / "examples" / name
    lock_path = directory / "config.lock"
    lock = parse_lock(lock_path.read_text("utf-8")) if lock_path.exists() else None
    result = validate_file(directory / "config.yaml", registry=registry, handlers=handlers, lock=lock)
    assert result.diagnostics == []
    assert result.valid is True
    assert result.handlers_checked is True


def test_examples_with_locks() -> None:
    assert sorted(LOCKED) == [
        "mcp-heavy",
        "memory-desk",
        "persona",
        "pr-reviewer",
        "remote-tool",
        "reviewer",
        "support-desk",
        "telemetry",
        "tiered-support",
        "trip-planner",
    ]


@pytest.mark.parametrize("name", LOCKED)
def test_example_config_lock_is_up_to_date_byte_for_byte(name: str) -> None:
    directory = ROOT / "examples" / name
    lock_path = directory / "config.lock"
    doc = parse_yaml((directory / "config.yaml").read_text("utf-8")).value
    previous = parse_lock(lock_path.read_text("utf-8"))
    result = create_lock(doc, base_dir=directory, registry=registry, previous=previous)
    assert result.diagnostics == []
    assert serialize_lock(result.lock).encode("utf-8") == lock_path.read_bytes()


@pytest.mark.parametrize("name", LOCKED)
def test_example_config_lock_is_reproduced_from_scratch(name: str) -> None:
    directory = ROOT / "examples" / name
    doc = parse_yaml((directory / "config.yaml").read_text("utf-8")).value
    result = create_lock(doc, base_dir=directory, registry=registry)
    assert result.diagnostics == []
    assert serialize_lock(result.lock).encode("utf-8") == (directory / "config.lock").read_bytes()


def test_the_reviewer_sub_agent_is_itself_a_valid_agent() -> None:
    result = validate_file(ROOT / "examples/reviewer/agents/test-runner.yaml", handlers=handlers)
    assert result.diagnostics == []


def test_the_persona_example_loads_both_sample_extensions() -> None:
    lock = parse_lock((ROOT / "examples/persona/config.lock").read_text("utf-8"))
    result = validate_file(ROOT / "examples/persona/config.yaml", registry=registry, lock=lock)
    assert [(e.id, e.version, e.blocks) for e in result.extensions] == [
        ("persona", "1.0.0", ["persona"]),
        ("emoji", "1.0.0", ["emoji"]),
    ]


CREW_EXAMPLES = [
    "research-crew",
    "design-review",
    "mixed-crew",
    "parallel-review",
    "hierarchy-launch",
    "review-crew",
    "refine-crew",
    "approval-crew",
]


@pytest.mark.parametrize("name", CREW_EXAMPLES)
def test_crew_example_is_valid(name: str) -> None:
    directory = ROOT / "examples" / name
    lock_path = directory / "crew.lock"
    lock = parse_lock(lock_path.read_text("utf-8")) if lock_path.exists() else None
    result = validate_file(directory / "crew.yaml", registry=registry, handlers=handlers, lock=lock)
    assert result.diagnostics == []
    assert result.valid is True
    assert result.pattern is not None


@pytest.mark.parametrize("name", CREW_EXAMPLES)
def test_crew_example_crew_lock_is_up_to_date_byte_for_byte(name: str) -> None:
    directory = ROOT / "examples" / name
    lock_path = directory / "crew.lock"
    doc = parse_yaml((directory / "crew.yaml").read_text("utf-8")).value
    previous = parse_lock(lock_path.read_text("utf-8"))
    result = create_lock(doc, base_dir=directory, registry=registry, previous=previous)
    assert result.diagnostics == []
    assert serialize_lock(result.lock).encode("utf-8") == lock_path.read_bytes()


@pytest.mark.parametrize("name", CREW_EXAMPLES)
def test_crew_example_crew_lock_is_reproduced_from_scratch(name: str) -> None:
    directory = ROOT / "examples" / name
    doc = parse_yaml((directory / "crew.yaml").read_text("utf-8")).value
    result = create_lock(doc, base_dir=directory, registry=registry)
    assert result.diagnostics == []
    assert serialize_lock(result.lock).encode("utf-8") == (directory / "crew.lock").read_bytes()
