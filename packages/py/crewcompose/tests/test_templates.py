"""agent/v1 templates (`{{params...}}`) and `when:` conditions: the shared evaluator and the validator's checks."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from crewcompose import (
    ConditionError,
    create_lock,
    holds,
    normalise_condition,
    parse_condition,
    render_string,
    render_text,
    validate_agent,
)
from helpers import agent, at, memory_registry, write_files

PARAMS = {"tier": {"type": "string", "default": "free"}, "budget": {"type": "number", "default": 5}}


def test_parses_each_comparison_into_the_structured_form() -> None:
    assert parse_condition("params.tier in ['gold', \"platinum\"]") == {
        "path": "params.tier",
        "in": ["gold", "platinum"],
    }
    assert parse_condition('params.tier not in [ "free" ]') == {"path": "params.tier", "not_in": ["free"]}
    assert parse_condition("params.tier == 'gold'") == {"path": "params.tier", "equals": "gold"}
    assert parse_condition("params.budget != 0") == {"not": {"path": "params.budget", "equals": 0}}
    assert parse_condition("params.flags.beta == true") == {"path": "params.flags.beta", "equals": True}
    assert parse_condition("params.limit in [1, -2.5, null]") == {"path": "params.limit", "in": [1, -2.5, None]}


@pytest.mark.parametrize(
    "bad",
    [
        "params.tier",
        "params.tier = 'gold'",
        "params.tier == gold",
        "params.tier in []",
        "params.tierin [1]",
        "params.tier == 'a' or 1",
        "params.tier == 'open",
    ],
)
def test_refuses_anything_that_is_not_one_comparison(bad: str) -> None:
    with pytest.raises(ConditionError):
        parse_condition(bad)


def test_parses_strings_nested_in_all_any_and_not() -> None:
    condition = normalise_condition({"all": ["params.tier == 'gold'", {"not": "params.budget == 0"}]})
    assert holds(condition, {"params": {"tier": "gold", "budget": 3}})
    assert not holds(condition, {"params": {"tier": "gold", "budget": 0}})


def test_compares_as_json_values() -> None:
    assert not holds({"path": "params.x", "equals": True}, {"params": {"x": 1}})
    assert holds({"path": "params.n", "in": [1, 2.0]}, {"params": {"n": 2}})
    assert holds({"path": "params.missing", "not_in": [1]}, {"params": {}})
    assert not holds({"path": "params.missing", "equals": None}, {"params": {}})


def test_fills_only_params_holes_leaving_other_braces_as_written() -> None:
    assert (
        render_text("{{params.tier}} and {{ other }}", {"params": {"tier": "gold"}}, {"params"})
        == "gold and {{ other }}"
    )
    assert render_string("{{params.budget}}", {"params": {"budget": 5}}, {"params"}) == 5
    assert render_text("{{params.budget}} USD", {"params": {"budget": 5.0}}, {"params"}) == "5 USD"


def test_accepts_templates_and_conditions_over_declared_params() -> None:
    result = validate_agent(
        agent(
            prompt='Plan {{params.tier}}; JSON looks like {{ "a": 1 }}.',
            params=PARAMS,
            tools={
                "t": {
                    "type": "function",
                    "description": "Spend up to {{params.budget}}.",
                    "when": "params.tier in ['gold', 'platinum']",
                }
            },
            mcp={
                "s": {
                    "url": "https://x.example",
                    "headers": {"X-Tier": "{{params.tier}}"},
                    "when": {"path": "params.tier", "equals": "gold"},
                }
            },
            skills=["skills://a/b", {"ref": "skills://a/c", "when": "params.tier != 'free'"}],
            guards={
                "before_turn": [
                    {
                        "handler": "h",
                        "with": {"max": "{{params.budget}}"},
                        "when": {"any": ["params.tier == 'free'", "params.budget == 0"]},
                        "optional": True,
                    }
                ]
            },
        )
    )
    assert result.diagnostics == []


INVALID: list[tuple[str, dict[str, Any], str, str]] = [
    (
        "an undeclared param",
        {"prompt": "Hi {{params.nme}}", "params": {"name": {"type": "string"}}},
        "unknown-param",
        "/prompt",
    ),
    ("an expression", {"prompt": "Hi {{params.a + 1}}", "params": PARAMS}, "interpolation", "/prompt"),
    (
        "a tool description",
        {"params": PARAMS, "tools": {"t": {"type": "function", "description": "{{params.x}}"}}},
        "unknown-param",
        "/tools/t/description",
    ),
    (
        "an MCP header",
        {"params": PARAMS, "mcp": {"s": {"url": "https://x.example", "headers": {"X-A": "{{params.x}}"}}}},
        "unknown-param",
        "/mcp/s/headers/X-A",
    ),
    (
        "a with: value",
        {"params": PARAMS, "hooks": {"before_turn": [{"handler": "h", "with": {"a": ["{{params.x}}"]}}]}},
        "unknown-param",
        "/hooks/before_turn/0/with/a/0",
    ),
    (
        "a malformed when:",
        {"params": PARAMS, "tools": {"t": {"type": "function", "description": "d", "when": "params.tier ~ 3"}}},
        "condition",
        "/tools/t/when",
    ),
    (
        "a when: on an undeclared param",
        {"params": PARAMS, "skills": [{"ref": "skills://a/b", "when": "params.plan == 'x'"}]},
        "unknown-param",
        "/skills/0/when",
    ),
    (
        "a when: off params",
        {
            "params": PARAMS,
            "tools": {"t": {"type": "function", "description": "d", "when": {"path": "session.id", "exists": True}}},
        },
        "unknown-param",
        "/tools/t/when",
    ),
    (
        "a malformed structured when:",
        {"params": PARAMS, "mcp": {"s": {"command": "x", "when": {"path": "params.tier"}}}},
        "schema",
        "/mcp/s/when",
    ),
    (
        "a guard with when: not optional",
        {"params": PARAMS, "guards": {"before_turn": [{"handler": "h", "when": "params.tier == 'free'"}]}},
        "required-guard",
        "/guards/before_turn/0/when",
    ),
    (
        "a guard set with when: not optional",
        {"params": PARAMS, "guards": {"before_turn": [{"use": "guardsets://a/b", "when": "params.tier == 'free'"}]}},
        "required-guard",
        "/guards/before_turn/0/when",
    ),
    (
        "a when: on a hook",
        {"params": PARAMS, "hooks": {"before_turn": [{"handler": "h", "when": "params.tier == 'free'"}]}},
        "schema",
        "/hooks/before_turn/0/when",
    ),
]


@pytest.mark.parametrize(("name", "extra", "code", "ptr"), INVALID, ids=[case[0] for case in INVALID])
def test_rejects(name: str, extra: dict[str, Any], code: str, ptr: str) -> None:
    result = validate_agent(agent(**extra))
    assert ptr in at(result, code), f"expected {code} at {ptr!r}, got {[d.to_json() for d in result.diagnostics]}"


def test_checks_a_templated_with_when_the_session_renders_it() -> None:
    handlers = {"budget": {"kinds": ["guard"], "schema": {"type": "object", "properties": {"max": {"type": "number"}}}}}
    templated = validate_agent(
        agent(params=PARAMS, guards={"before_turn": [{"handler": "budget", "with": {"max": "{{params.budget}}"}}]}),
        handlers=handlers,
    )
    assert templated.diagnostics == []
    literal = validate_agent(
        agent(guards={"before_turn": [{"handler": "budget", "with": {"max": "five"}}]}), handlers=handlers
    )
    assert at(literal, "handler-with") == ["/guards/before_turn/0/with/max"]


def test_locks_every_part_whatever_its_when_says(tmp_path: Path) -> None:
    write_files(tmp_path, {"skills/house/SKILL.md": "house rules"})
    doc = agent(
        params=PARAMS,
        skills=["skills://skillhub/code-review@1.4", {"ref": "file:./skills/house", "when": "params.tier == 'gold'"}],
    )
    result = create_lock(doc, base_dir=tmp_path, registry=memory_registry())
    assert result.diagnostics == []
    assert list(result.lock.references) == ["skills://skillhub/code-review@1.4", "file:./skills/house"]
