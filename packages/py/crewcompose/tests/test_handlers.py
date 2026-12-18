"""Port of test/handlers.test.ts."""

from __future__ import annotations

import re

from crewcompose import HandlerCatalog, parse_handler_catalog, validate_agent
from helpers import agent, at, codes

handlers: HandlerCatalog = {
    "audit-log": {"kinds": ["hook"]},
    "cost-budget": {
        "kinds": ["guard"],
        "schema": {
            "type": "object",
            "required": ["max_usd"],
            "properties": {"max_usd": {"type": "number"}},
            "additionalProperties": False,
        },
    },
    "redact-pii": {},
}


def test_accepts_registered_handlers() -> None:
    doc = agent(
        hooks={"after_tool_call": [{"handler": "audit-log"}, {"handler": "redact-pii"}]},
        guards={"before_tool_call": [{"handler": "cost-budget", "with": {"max_usd": 5}}, {"handler": "redact-pii"}]},
    )
    result = validate_agent(doc, handlers=handlers)
    assert result.diagnostics == []
    assert result.handlers_checked is True


def test_rejects_an_unknown_handler() -> None:
    result = validate_agent(
        agent(guards={"before_tool_call": [{"handler": "cost-budgt", "with": {"max_usd": 1}}]}), handlers=handlers
    )
    assert at(result, "unknown-handler") == ["/guards/before_tool_call/0/handler"]
    assert re.search(r'did you mean "cost-budget"', result.diagnostics[0].message)


def test_rejects_an_unknown_hook_handler_too() -> None:
    result = validate_agent(agent(hooks={"on_session_end": [{"handler": "nope"}]}), handlers=handlers)
    assert codes(result) == ["unknown-handler"]


def test_does_not_treat_inherited_object_keys_as_handlers() -> None:
    for name in ("constructor", "keys", "get", "items"):
        result = validate_agent(agent(hooks={"on_session_end": [{"handler": name}]}), handlers=handlers)
        assert codes(result) == ["unknown-handler"], name


def test_rejects_a_guard_only_handler_used_as_a_hook() -> None:
    result = validate_agent(
        agent(hooks={"before_turn": [{"handler": "cost-budget", "with": {"max_usd": 1}}]}), handlers=handlers
    )
    assert codes(result) == ["handler-kind"]


def test_validates_with_against_the_handler_schema() -> None:
    result = validate_agent(
        agent(guards={"before_turn": [{"handler": "cost-budget", "with": {"max_usd": "five"}}]}), handlers=handlers
    )
    assert at(result, "handler-with") == ["/guards/before_turn/0/with/max_usd"]
    missing = validate_agent(agent(guards={"before_turn": [{"handler": "cost-budget"}]}), handlers=handlers)
    assert at(missing, "handler-with") == ["/guards/before_turn/0/with"]


def test_says_when_handler_names_went_unchecked() -> None:
    result = validate_agent(agent(hooks={"before_turn": [{"handler": "anything"}]}))
    assert result.diagnostics == []
    assert result.handlers_checked is False


def test_parses_a_handlers_v1_catalogue_and_rejects_a_malformed_one() -> None:
    good = parse_handler_catalog({"spec": "handlers/v1", "handlers": {"a-b": {"kinds": ["hook"]}}})
    assert good.catalog == {"a-b": {"kinds": ["hook"]}}
    bad = parse_handler_catalog({"spec": "handlers/v1", "handlers": {"a": {"kinds": ["filter"]}}})
    assert bad.catalog is None
    assert len(bad.issues) > 0
