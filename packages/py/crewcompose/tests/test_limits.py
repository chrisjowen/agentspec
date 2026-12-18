"""Port of test/limits.test.ts: limits (§7.5), model fallback (§5.6) and context policies (§5.7)."""

from __future__ import annotations

import math
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from crewcompose import (
    DirectoryRegistry,
    duration_ms,
    limit_caps,
    token_count,
    validate_agent,
    validate_crew,
    widened_limits,
)
from helpers import ROOT, agent, at, codes

registry = DirectoryRegistry(ROOT / "registry", default_registry="crewcompose")

LIMITS: dict[str, Any] = {
    "max_turns": 50,
    "max_steps": 40,
    "max_tool_calls": 200,
    "tokens": {"input": "2m", "output": "200k"},
    "timeout": "30m",
    "turn_timeout": "5m",
    "budget_usd": 5,
    "on_exceeded": "end_turn",
}


class TestAgentLimits:
    def test_accepts_every_limit_fallback_rules_a_context_policy_and_the_new_events(self) -> None:
        events = ("on_limit", "on_model_switch", "before_compaction", "after_compaction")
        doc = agent(
            limits=LIMITS,
            model={
                "prefer": ["claude-opus"],
                "fallback": [
                    {"on": ["overloaded", "rate_limited"], "to": ["claude-sonnet"], "after": 2},
                    {"on": ["context_exceeded"], "to": ["gemini-pro"], "min_context": "1m"},
                    {"on": ["refused"], "to": []},
                ],
                "context": {
                    "strategy": "compact",
                    "at": "80%",
                    "keep": {"first_turns": 1, "last_turns": 6, "tools": ["lookup"]},
                    "summarizer": {"prefer": ["claude-haiku"]},
                    "max_compactions": 5,
                },
            },
            hooks={event: [{"handler": "h"}] for event in events},
            guards={event: [{"handler": "h"}] for event in events},
        )
        assert validate_agent(doc).diagnostics == []

    @pytest.mark.parametrize(
        ("extra", "where"),
        [
            ({"limits": {"max_hours": 2}}, "/limits/max_hours"),
            ({"limits": {"timeout": "30 minutes"}}, "/limits/timeout"),
            ({"limits": {"budget_usd": 0}}, "/limits/budget_usd"),
            ({"limits": {"tokens": {}}}, "/limits/tokens"),
            ({"limits": {"on_exceeded": "pause"}}, "/limits/on_exceeded"),
            ({"model": {"fallback": [{"on": ["flaky"], "to": ["x"]}]}}, "/model/fallback/0/on/0"),
            ({"model": {"fallback": [{"on": ["overloaded"]}]}}, "/model/fallback/0"),
            ({"model": {"context": {"strategy": "forget"}}}, "/model/context/strategy"),
            ({"model": {"context": {"strategy": "fail", "at": "120%"}}}, "/model/context/at"),
            ({"model": {"context": {"strategy": "truncate", "summarizer": {"prefer": ["x"]}}}}, "/model/context"),
        ],
        ids=[
            "an unknown limit",
            "a malformed duration",
            "a zero budget",
            "empty token limits",
            "an unknown on_exceeded",
            "an unknown error class",
            "a fallback rule without to",
            "an unknown strategy",
            "a percentage over 100",
            "a summarizer without compact",
        ],
    )
    def test_rejects(self, extra: dict[str, Any], where: str) -> None:
        result = validate_agent(agent(**extra))
        assert where in at(result, "schema"), result.diagnostics

    def test_compares_caps_across_units(self) -> None:
        assert limit_caps(LIMITS) == {
            "max_turns": 50,
            "max_steps": 40,
            "max_tool_calls": 200,
            "tokens.input": 2_000_000,
            "tokens.output": 200_000,
            "timeout": 1_800_000,
            "turn_timeout": 300_000,
            "budget_usd": 5,
        }
        widened = widened_limits(
            {"timeout": "30m", "tokens": {"input": "2m"}}, {"timeout": "1h", "tokens": {"input": "1m"}, "max_steps": 3}
        )
        assert [w.cap for w in widened] == ["timeout"]

    def test_parses_counts_and_durations(self) -> None:
        assert (token_count("200k"), token_count("1M"), token_count(128)) == (200_000, 1_000_000, 128)
        assert math.isnan(token_count("1.5k"))
        assert (duration_ms("500ms"), duration_ms("30s"), duration_ms("2h")) == (500, 30_000, 7_200_000)
        assert math.isnan(duration_ms("0s"))


@pytest.fixture
def crew_dir(temp_dir: Callable[..., Path]) -> Path:
    return temp_dir(
        {
            "coder.yaml": "spec: agent/v1\nname: coder\nprompt: Code.\nlimits: { budget_usd: 5, max_steps: 20 }\n",
            "free.yaml": "spec: agent/v1\nname: free\nprompt: Anything.\n",
        }
    )


def crew(overrides: dict[str, Any], extra: dict[str, Any] | None = None) -> dict[str, Any]:
    return {
        "spec": "crew/v1",
        "name": "c",
        "pattern": "orchestrator@1",
        "members": {
            "lead": {"agent": "file:./free.yaml"},
            "coder": {"agent": "file:./coder.yaml", "overrides": {"limits": overrides}},
            **(extra or {}),
        },
        "orchestrator": {"lead": "lead"},
    }


class TestOverridesLimits:
    def test_accepts_overrides_that_tighten_or_cap_what_the_agent_leaves_open(self, crew_dir: Path) -> None:
        result = validate_crew(crew({"budget_usd": 2, "max_tool_calls": 10}), base_dir=crew_dir, registry=registry)
        assert result.diagnostics == []

    def test_rejects_an_override_that_would_loosen_the_agent(self, crew_dir: Path) -> None:
        result = validate_crew(crew({"budget_usd": 10, "max_steps": 20}), base_dir=crew_dir, registry=registry)
        assert codes(result) == ["limit-widened"]
        assert at(result, "limit-widened") == ["/members/coder/overrides/limits/budget_usd"]

    def test_points_at_a_widened_token_limit(self, crew_dir: Path, temp_dir: Callable[..., Path]) -> None:
        directory = temp_dir(
            {
                "coder.yaml": "spec: agent/v1\nname: coder\nprompt: Code.\nlimits: { tokens: { input: 2k } }\n",
                "free.yaml": "spec: agent/v1\nname: free\nprompt: Anything.\n",
            }
        )
        result = validate_crew(crew({"tokens": {"input": "3k"}}), base_dir=directory, registry=registry)
        assert at(result, "limit-widened") == ["/members/coder/overrides/limits/tokens/input"]

    def test_rejects_limits_on_a_remote_member(self, crew_dir: Path) -> None:
        far = {
            "far": {
                "remote": {"protocol": "http", "url": "https://x.example"},
                "overrides": {"limits": {"max_turns": 1}},
            }
        }
        result = validate_crew(crew({"budget_usd": 1}, far), base_dir=crew_dir, registry=registry)
        assert at(result, "member-override") == ["/members/far/overrides/limits"]

    def test_is_not_checked_without_a_base_dir(self) -> None:
        assert "limit-widened" not in codes(validate_crew(crew({"budget_usd": 10}), registry=registry))
