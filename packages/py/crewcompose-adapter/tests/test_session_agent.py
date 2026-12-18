"""agent_for_session: templates filled and when: applied once, when a session is set up."""

from __future__ import annotations

import dataclasses
from typing import Any

import pytest

from crewcompose_adapter import HandlerRegistry, ParamsError, ResolvedAgent, agent_for_session, load_agent_document

HANDLERS = HandlerRegistry().guard(
    "budget",
    lambda *_: "allow",
    schema={"type": "object", "properties": {"max": {"type": "number"}}, "required": ["max"]},
)


def _load(**extra: Any) -> ResolvedAgent:
    return load_agent_document({"spec": "agent/v1", "name": "a", "prompt": "Hi.", **extra}, handlers=HANDLERS.catalog())


def test_leaves_the_definition_whole_and_gives_the_session_only_what_its_params_allow() -> None:
    definition = _load(
        params={"tier": {"type": "string"}},
        tools={
            "echo": {"type": "function", "description": "Echo for {{params.tier}}."},
            "add": {"type": "function", "description": "Add.", "when": "params.tier == 'gold'"},
        },
        mcp={
            "s": {
                "url": "https://x.example",
                "headers": {"X-Tier": "{{params.tier}}"},
                "when": {"path": "params.tier", "in": ["gold", "free"]},
            }
        },
    )
    free = agent_for_session(definition, {"tier": "free"})
    assert [(t.name, t.description) for t in free.tools] == [("echo", "Echo for free.")]
    assert [m.headers for m in free.mcp] == [{"X-Tier": "free"}]
    assert [t.name for t in definition.tools] == ["echo", "add"]
    assert definition.tools[0].description == "Echo for {{params.tier}}."


def test_keeps_a_typed_value_typed_and_checks_the_rendered_with() -> None:
    definition = _load(
        params={"max": {"type": ["number", "string"]}},
        guards={"before_turn": [{"handler": "budget", "with": {"max": "{{params.max}}"}}]},
    )
    assert agent_for_session(definition, {"max": 5}, HANDLERS.catalog()).guards["before_turn"][0].with_ == {"max": 5}
    with pytest.raises(ParamsError, match="must be number"):
        agent_for_session(definition, {"max": "five"}, HANDLERS.catalog())


def test_refuses_a_param_that_would_smuggle_a_secret_placeholder_into_an_mcp_header() -> None:
    definition = _load(
        params={"tier": {"type": "string"}},
        mcp={"s": {"url": "https://x.example", "headers": {"X-Tier": "{{params.tier}}"}}},
    )
    with pytest.raises(ParamsError, match="secret"):
        agent_for_session(definition, {"tier": "${secret:OTHER_TOKEN}"})


def test_only_removes_a_guard_marked_optional() -> None:
    definition = _load(
        params={"tier": {"type": "string"}},
        guards={
            "before_turn": [
                {"handler": "budget", "with": {"max": 1}, "when": "params.tier == 'gold'", "optional": True}
            ]
        },
    )
    assert agent_for_session(definition, {"tier": "free"}).guards["before_turn"] == []
    assert len(agent_for_session(definition, {"tier": "gold"}).guards["before_turn"]) == 1
    # A hand-built definition with a non-optional guard under when: keeps the guard.
    strict = dataclasses.replace(
        definition, guards={"before_turn": [dataclasses.replace(definition.guards["before_turn"][0], optional=False)]}
    )
    assert len(agent_for_session(strict, {"tier": "free"}).guards["before_turn"]) == 1
