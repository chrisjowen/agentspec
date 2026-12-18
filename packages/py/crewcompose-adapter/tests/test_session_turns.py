"""Port of the "session turns" tests of test/runtime.test.ts and of test/conformance-runner.test.ts."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from crewcompose_adapter import (
    Capability,
    GuardDecision,
    HandlerRegistry,
    HarnessTurn,
    InMemoryMemoryProvider,
    MemorySessionStore,
    PolicyEvent,
    SessionPlan,
    create_agent,
)
from crewcompose_adapter.conformance import CONFORMANCE_DIR, ScriptedModel, run_scenario
from reference_adapter import CAPABILITIES, ReferenceAdapter


class _Session:
    def __init__(self, reply: str, inputs: list[str]) -> None:
        self._reply = reply
        self._inputs = inputs

    async def send(self, text: str) -> HarnessTurn:
        self._inputs.append(text)
        return HarnessTurn(self._reply, cost_usd=0.5)

    async def close(self) -> None:
        pass


class CostingAdapter(ReferenceAdapter):
    """A harness that answers every input with `reply`, reporting a cost, and records every input it was sent."""

    def __init__(self, reply: str) -> None:
        super().__init__(ScriptedModel())
        self.reply = reply
        self.inputs: list[str] = []

    async def create_session(self, plan: SessionPlan) -> _Session:  # type: ignore[override]
        return _Session(self.reply, self.inputs)


async def test_keeps_the_reported_cost_on_a_withheld_turn(tmp_path: Path) -> None:
    (tmp_path / "config.yaml").write_text(
        "spec: agent/v1\nname: a\nprompt: a\nguards:\n  before_response: [{ handler: no }]\n"
    )
    sessions = MemorySessionStore()
    handlers = HandlerRegistry().guard("no", lambda *_: GuardDecision("deny", "withheld"))
    agent = await create_agent(tmp_path / "config.yaml", CostingAdapter("secret"), handlers=handlers, sessions=sessions)
    session = await agent.start_session()
    result = await session.turn("hi")
    assert (result.status, result.cost_usd) == ("withheld", 0.5)
    stored = await sessions.load(session.id)
    assert stored is not None
    turn = stored.turns[0]
    assert (turn["status"], turn.get("costUsd"), turn.get("output")) == ("withheld", 0.5, None)


async def test_tells_the_model_once_which_auto_facts_a_guard_refused(tmp_path: Path) -> None:
    (tmp_path / "config.yaml").write_text(
        "\n".join(
            [
                "spec: agent/v1",
                "name: a",
                "prompt: a",
                "memory:",
                "  notes: { provider: mem, scope: user, read: tool, write: auto }",
                "guards:",
                "  before_memory_write: [{ handler: no-addresses }]",
            ]
        )
    )
    memory = InMemoryMemoryProvider(
        extract=lambda text, _response: [text[9:].strip(), "Likes tea."] if text.startswith("remember:") else []
    )

    def no_addresses(event: PolicyEvent, _config: dict[str, Any]) -> GuardDecision:
        return (
            GuardDecision("deny", "no addresses") if "Street" in str(event.data.get("text")) else GuardDecision("allow")
        )

    handlers = HandlerRegistry().memory("mem", memory).guard("no-addresses", no_addresses)
    adapter = CostingAdapter("ok")
    agent = await create_agent(tmp_path / "config.yaml", adapter, handlers=handlers)
    session = await agent.start_session(identity={"user": "u1"})
    for text in ("remember: Lives on Main Street.", "second", "third"):
        await session.turn(text)
    assert [item.text for _, item in memory.all()] == ["Likes tea."]
    assert adapter.inputs == [
        "remember: Lives on Main Street.",
        '<memory-write-denied source="memory:notes">\n- Lives on Main Street.: no addresses\n</memory-write-denied>\n\nsecond',
        "third",
    ]


RESUMED = CONFORMANCE_DIR / "scenarios" / "116-session-resume-memory.yaml"


class IgnoresHistory(ReferenceAdapter):
    """The reference harness, but its sessions drop the stored turns they are seeded with."""

    def __init__(self, model: ScriptedModel, capabilities: dict[str, Capability] = CAPABILITIES) -> None:
        super().__init__(model)
        self.capabilities = capabilities

    async def create_session(self, plan: SessionPlan):  # type: ignore[no-untyped-def]
        return await super().create_session(replace(plan, history=[]))


async def test_the_runner_fails_a_native_harness_that_never_gives_the_model_the_stored_turns() -> None:
    with pytest.raises(AssertionError, match=r"should have shown 'My name is Ada\.'"):
        await run_scenario(RESUMED, IgnoresHistory)


async def test_the_runner_passes_the_reference_harness_and_an_emulated_one() -> None:
    await run_scenario(RESUMED, ReferenceAdapter)
    emulated = {**CAPABILITIES, "sessions.resume": Capability("emulated", "In the prompt.")}
    await run_scenario(RESUMED, lambda model: IgnoresHistory(model, emulated))
