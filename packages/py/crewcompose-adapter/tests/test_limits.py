"""Port of test/limits.test.ts: limits and context policies in the runtime."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest

from crewcompose_adapter import (
    BindingError,
    HandlerRegistry,
    PolicyEvent,
    Tokens,
    ToolContext,
    UnsupportedFeatureError,
    create_agent,
)
from crewcompose_adapter.capabilities import Capability
from crewcompose_adapter.conformance import ScriptedModel
from reference_adapter import CAPABILITIES, CREW, ReferenceAdapter


def write(directory: Path, files: dict[str, str]) -> Path:
    for name, text in files.items():
        (directory / name).write_text(text, encoding="utf-8")
    return directory / "config.yaml"


def echo(args: dict[str, Any], _ctx: ToolContext) -> str:
    return f"echo: {args.get('text')}"


class _NoCost(ReferenceAdapter):
    """The reference harness, without cost reporting."""

    crew = {**CREW, "cost_reporting": False}


class TestLimitsInTheRuntime:
    async def test_counts_what_a_sub_agent_spends_against_the_calling_session(self, tmp_path: Path) -> None:
        config = write(
            tmp_path,
            {
                "config.yaml": "\n".join(
                    [
                        "spec: agent/v1",
                        "name: parent",
                        "prompt: Delegate.",
                        "limits: { tokens: { input: 100 } }",
                        "tools:",
                        "  helper: { type: agent, description: Helps., ref: file:./helper.yaml }",
                    ]
                ),
                "helper.yaml": "spec: agent/v1\nname: helper\nprompt: Help.\n",
            },
        )
        model = ScriptedModel()
        agent = await create_agent(config, ReferenceAdapter(model))
        session = await agent.start_session()
        model.push(
            [
                {"tool_calls": [{"name": "helper", "args": {"prompt": "Read everything."}}], "usage": {"input": 10}},
                {"text": "Read it all.", "usage": {"input": 150, "output": 20, "cost_usd": 0.5}},
                {"text": "never reached"},
            ]
        )
        result = await session.turn("Go.")
        assert (result.status, result.limit) == ("limit-exceeded", "tokens.input")
        assert session.counters.tokens == Tokens(160, 20, 180)
        assert session.counters.cost_usd == 0.5
        assert model.pending == 1
        await session.close()

    async def test_tells_on_session_end_why_the_session_ended_with_its_counters(self, tmp_path: Path) -> None:
        seen: list[PolicyEvent] = []
        config = write(
            tmp_path,
            {
                "config.yaml": "spec: agent/v1\nname: a\nprompt: Hi.\nlimits: { max_turns: 1, on_exceeded: end_session }\n"
                "hooks:\n  on_session_end: [{ handler: watch }]\n"
            },
        )
        model = ScriptedModel()
        handlers = HandlerRegistry().hook("watch", lambda event, _config: seen.append(event))
        agent = await create_agent(config, ReferenceAdapter(model), handlers=handlers)
        session = await agent.start_session()
        model.push([{"text": "Hi."}])
        assert (await session.turn("one")).status == "ok"
        second = await session.turn("two")
        assert (second.status, second.ended) == ("limit-exceeded", True)
        await session.close()
        assert seen[0].data["reason"] == "limit-exceeded"
        assert seen[0].data["counters"].turns == 1

    async def test_reports_the_counters_on_every_ok_turn(self, tmp_path: Path) -> None:
        config = write(
            tmp_path,
            {
                "config.yaml": "spec: agent/v1\nname: a\nprompt: Hi.\ntools:\n  echo: { type: function, description: Echo. }\n"
            },
        )
        model = ScriptedModel()
        agent = await create_agent(config, ReferenceAdapter(model), tools={"echo": echo})
        model.push(
            [
                {"tool_calls": [{"name": "echo", "args": {"text": "x"}}], "usage": {"input": 5, "output": 1}},
                {"text": "Done.", "usage": {"input": 7, "output": 2}},
            ]
        )
        result = await agent.run("go")
        assert result.status == "ok"
        assert result.counters is not None
        usage = result.counters
        assert (usage.turns, usage.steps, usage.tool_calls, usage.tokens, usage.cost_usd) == (
            1,
            2,
            1,
            Tokens(12, 3, 15),
            0,
        )

    async def test_refuses_a_budget_on_a_harness_that_does_not_report_cost(self, tmp_path: Path) -> None:
        config = write(tmp_path, {"config.yaml": "spec: agent/v1\nname: a\nprompt: Hi.\nlimits: { budget_usd: 1 }\n"})
        with pytest.raises(UnsupportedFeatureError) as raised:
            await create_agent(config, _NoCost(ScriptedModel()))
        assert [(i.code, i.part) for i in raised.value.issues] == [("limit-unsupported", "limits.budget_usd")]
        assert "[limit-unsupported] limits.budget_usd" in str(raised.value)

    async def test_refuses_a_crew_override_that_adds_a_budget_the_harness_cannot_count(self, tmp_path: Path) -> None:
        config = write(tmp_path, {"config.yaml": "spec: agent/v1\nname: a\nprompt: Hi.\n"})
        agent = await create_agent(config, _NoCost(ScriptedModel()))
        with pytest.raises(UnsupportedFeatureError):
            agent.plan(limits={"budget_usd": 1})

    async def test_a_crew_override_tightens_the_agent_limits(self, tmp_path: Path) -> None:
        config = write(
            tmp_path, {"config.yaml": "spec: agent/v1\nname: a\nprompt: Hi.\nlimits: { max_turns: 5, max_steps: 3 }\n"}
        )
        agent = await create_agent(config, ReferenceAdapter(ScriptedModel()))
        plan = agent.plan(limits={"max_turns": 9, "max_steps": 1, "max_tool_calls": 2})
        assert plan.limits.spec is not None
        assert plan.limits.spec.caps == {"max_turns": 5, "max_steps": 1, "max_tool_calls": 2}

    async def test_counts_a_sub_agents_spend_even_when_its_own_before_response_guard_withholds_the_answer(
        self, tmp_path: Path
    ) -> None:
        config = write(
            tmp_path,
            {
                "config.yaml": "\n".join(
                    [
                        "spec: agent/v1",
                        "name: parent",
                        "prompt: Delegate.",
                        "tools:",
                        "  helper: { type: agent, description: Helps., ref: file:./helper.yaml }",
                    ]
                ),
                "helper.yaml": "spec: agent/v1\nname: helper\nprompt: Help.\nguards:\n  before_response: [{ handler: deny }]\n",
            },
        )
        model = ScriptedModel()
        handlers = HandlerRegistry().guard("deny", lambda _event, _config: "deny")
        agent = await create_agent(config, ReferenceAdapter(model), handlers=handlers)
        session = await agent.start_session()
        model.push(
            [
                {"tool_calls": [{"name": "helper", "args": {"prompt": "Go."}}]},
                {"text": "never seen", "usage": {"cost_usd": 0.2}},
                {"text": "Done."},
            ]
        )
        result = await session.turn("Go.")
        assert result.status == "ok"
        # The sub-agent's own answer was withheld, but what it cost still rolled into the parent.
        assert session.counters.cost_usd == 0.2
        await session.close()

    async def test_a_wall_clock_limit_cancels_an_in_flight_sub_agents_own_tool_call_too(self, tmp_path: Path) -> None:
        config = write(
            tmp_path,
            {
                "config.yaml": "\n".join(
                    [
                        "spec: agent/v1",
                        "name: parent",
                        "prompt: Delegate.",
                        "limits: { turn_timeout: 50ms }",
                        "tools:",
                        "  helper: { type: agent, description: Helps., ref: file:./helper.yaml }",
                    ]
                ),
                "helper.yaml": "\n".join(
                    [
                        "spec: agent/v1",
                        "name: helper",
                        "prompt: Sleep.",
                        "tools:",
                        "  sleep: { type: function, description: Sleeps., parameters: { type: object, properties: { ms: { type: number } }, required: [ms] } }",
                    ]
                ),
            },
        )
        cancelled = False

        async def sleep(args: dict[str, Any], _ctx: ToolContext) -> str:
            nonlocal cancelled
            try:
                await asyncio.sleep(float(args["ms"]) / 1000)
            except asyncio.CancelledError:
                cancelled = True
                raise
            return "slept"

        model = ScriptedModel()
        agent = await create_agent(config, ReferenceAdapter(model), tools={"sleep": sleep})
        session = await agent.start_session()
        model.push(
            [
                {"tool_calls": [{"name": "helper", "args": {"prompt": "Go."}}]},
                {"tool_calls": [{"name": "sleep", "args": {"ms": 5000}}]},
                {"text": "never reached"},
                {"text": "never reached"},
            ]
        )
        result = await session.turn("Go.")
        assert (result.status, result.limit) == ("limit-exceeded", "turn_timeout")
        assert cancelled is True
        await session.close()

    async def test_a_host_cancellation_on_an_agent_with_no_limits_propagates_as_itself(self, tmp_path: Path) -> None:
        config = write(
            tmp_path,
            {
                "config.yaml": "spec: agent/v1\nname: a\nprompt: Wait.\ntools:\n  wait: { type: function, description: Waits. }\n"
            },
        )
        cancelled_tool_call = False

        async def wait(_args: dict[str, Any], _ctx: ToolContext) -> str:
            nonlocal cancelled_tool_call
            try:
                await asyncio.sleep(5)
            except asyncio.CancelledError:
                cancelled_tool_call = True
                raise
            return "done"

        model = ScriptedModel()
        agent = await create_agent(config, ReferenceAdapter(model), tools={"wait": wait})
        session = await agent.start_session()
        model.push([{"tool_calls": [{"name": "wait", "args": {}}]}, {"text": "never reached"}])

        cancelled = asyncio.Event()

        async def cancel_soon() -> None:
            await asyncio.sleep(0.01)
            cancelled.set()

        canceller = asyncio.ensure_future(cancel_soon())
        with pytest.raises(asyncio.CancelledError):
            await session.turn("go", cancelled=cancelled)
        await canceller
        assert cancelled_tool_call is True
        assert session.ended is False
        await session.close()


class TestContextPolicyInTheRuntime:
    async def test_needs_every_named_summariser_registered(self, tmp_path: Path) -> None:
        config = write(
            tmp_path,
            {
                "config.yaml": "spec: agent/v1\nname: a\nprompt: Hi.\nmodel:\n"
                "  context: { strategy: compact, summarizer: { handler: summarise } }\n"
            },
        )
        with pytest.raises(BindingError):
            await create_agent(config, ReferenceAdapter(ScriptedModel()))
        await create_agent(
            config, ReferenceAdapter(ScriptedModel()), summarizers={"summarise": lambda _items, _config: "summary"}
        )

    async def test_refuses_to_bind_model_fallback_on_a_harness_that_marks_it_unsupported(self, tmp_path: Path) -> None:
        class NoFallback(ReferenceAdapter):
            """A harness that drops model.fallback and whose own prepare checks nothing: the core still refuses."""

            capabilities = {**CAPABILITIES, "model.fallback": Capability("unsupported", "")}

            def prepare(self, agent: Any) -> None:
                pass

        config = write(
            tmp_path,
            {
                "config.yaml": "spec: agent/v1\nname: a\nprompt: Hi.\nmodel:\n"
                "  prefer: [primary]\n  fallback: [{ on: [unavailable], to: [secondary] }]\n"
            },
        )
        with pytest.raises(UnsupportedFeatureError, match=r"model\.fallback"):
            await create_agent(config, NoFallback(ScriptedModel()))

    async def test_refuses_to_bind_model_context_on_a_harness_that_marks_it_unsupported(self, tmp_path: Path) -> None:
        class NoContext(ReferenceAdapter):
            """A harness that drops model.context and whose own prepare checks nothing: the core still refuses."""

            capabilities = {**CAPABILITIES, "model.context": Capability("unsupported", "")}

            def prepare(self, agent: Any) -> None:
                pass

        config = write(
            tmp_path,
            {
                "config.yaml": "spec: agent/v1\nname: a\nprompt: Hi.\nmodel:\n  context: { strategy: truncate, at: 500 }\n"
            },
        )
        with pytest.raises(UnsupportedFeatureError, match=r"model\.context"):
            await create_agent(config, NoContext(ScriptedModel()))
