"""Crew delegates the lead's harness runs as native sub-agents: their limits, spend and stored sessions."""

import json
from pathlib import Path
from typing import Any

import pytest
from crew_helpers import REGISTRY, CostlyAdapter, write_crew

from crewcompose_adapter import (
    GuardDecision,
    HandlerRegistry,
    MemorySessionStore,
    Policy,
    PolicyEvent,
    ReportedUsage,
    SessionInfo,
    SessionMeter,
    UnsupportedFeatureError,
    create_crew,
    parse_limits,
)
from crewcompose_adapter.conformance import ScriptedModel
from crewcompose_adapter.crew.sessions import NativeDelegate
from crewcompose_adapter.session import NativeSession
from reference_adapter import CREW, ReferenceAdapter


async def test_a_native_delegates_own_spend_counts_against_the_crew_run_too(tmp_path: Path) -> None:
    path = write_crew(
        tmp_path,
        {
            "pattern": "orchestrator@1",
            "members": {"lead": {"agent": "file:./lead.yaml"}, "helper": {"agent": "file:./helper.yaml"}},
            "orchestrator": {"lead": "lead"},
        },
        {"lead": "Lead.", "helper": "Helper."},
    )
    model = ScriptedModel()
    model.push(
        [
            {"tool_calls": [{"name": "helper", "args": {"prompt": "one"}}]},
            {"text": "Helped.", "usage": {"cost_usd": 0.3}},
            {"text": "Done."},
        ]
    )
    crew = await create_crew(path, ReferenceAdapter(model), registry=REGISTRY)
    result = await crew.run("Go")
    assert result.text == "Done."
    assert result.cost_usd == 0.3
    answer = next(m for m in result.transcript if m.from_ == "helper" and m.to == "lead")
    assert answer.reported_cost_usd == 0.3


class NoDelegateUsageAdapter(ReferenceAdapter):
    crew = {**CREW, "delegate_usage_reporting": False}


async def test_refuses_mode_native_for_a_delegate_with_its_own_limits_without_delegate_usage_reporting(
    tmp_path: Path,
) -> None:
    (tmp_path / "lead.yaml").write_text("spec: agent/v1\nname: lead\nprompt: Lead.\n", encoding="utf-8")
    (tmp_path / "helper.yaml").write_text(
        "spec: agent/v1\nname: helper\nprompt: Helper.\nlimits: { max_turns: 3 }\n", encoding="utf-8"
    )
    path = tmp_path / "crew.yaml"
    path.write_text(
        json.dumps(
            {
                "spec": "crew/v1",
                "name": "test-crew",
                "pattern": "orchestrator@1",
                "members": {"lead": {"agent": "file:./lead.yaml"}, "helper": {"agent": "file:./helper.yaml"}},
                "orchestrator": {"lead": "lead", "mode": "native"},
            }
        ),
        encoding="utf-8",
    )
    with pytest.raises(UnsupportedFeatureError, match="delegate_usage_reporting"):
        await create_crew(path, NoDelegateUsageAdapter(ScriptedModel()), registry=REGISTRY)


async def test_stores_a_native_delegates_session_and_each_delegation_with_the_crews_retention(tmp_path: Path) -> None:
    (tmp_path / "lead.yaml").write_text(
        "spec: agent/v1\nname: lead\nprompt: You are lead.\nsession: { retention: 1d }\n"
    )
    (tmp_path / "helper.yaml").write_text(
        "spec: agent/v1\nname: helper\nprompt: You are helper.\n"
        "hooks:\n  on_session_start: [{ handler: record }]\n  on_session_end: [{ handler: record }]\n"
        "guards:\n  before_response: [{ handler: no-secret }]\n"
    )
    path = tmp_path / "crew.yaml"
    crew_doc = {
        "spec": "crew/v1",
        "name": "test-crew",
        "pattern": "orchestrator@1",
        "members": {"lead": {"agent": "file:./lead.yaml"}, "helper": {"agent": "file:./helper.yaml"}},
        "orchestrator": {"lead": "lead", "mode": "native"},
        "session": {"retention": "7d"},
    }
    path.write_text(json.dumps(crew_doc))
    model = ScriptedModel()
    model.push(
        [
            {"tool_calls": [{"name": "helper", "args": {"prompt": "task one"}}]},
            {"text": "answer one"},
            {"tool_calls": [{"name": "helper", "args": {"prompt": "task two"}}]},
            {"text": "the secret"},
            {"text": "Done."},
        ]
    )
    events: list[str] = []

    def record(event: PolicyEvent, _config: dict[str, Any]) -> None:
        events.append(f"{event.name} resumed={event.data.get('resumed')}")

    def no_secret(event: PolicyEvent, _config: dict[str, Any]) -> GuardDecision:
        return (
            GuardDecision("deny", "no secrets")
            if "secret" in str(event.data.get("response") or "")
            else GuardDecision("allow")
        )

    handlers = HandlerRegistry().hook("record", record).guard("no-secret", no_secret)
    sessions = MemorySessionStore()
    crew = await create_crew(path, CostlyAdapter(model), registry=REGISTRY, handlers=handlers, sessions=sessions)
    result = await crew.run("Go")
    assert result.text == "Done."
    assert events == ["on_session_start resumed=False", "on_session_end resumed=False"]
    [helper] = await sessions.list(agent="helper")
    assert helper.get("retention") == "7d", "the crew's retention, as the helper sets none"
    stored = await sessions.load(helper["id"])
    assert stored is not None
    assert [(t["index"], t["input"], t["status"], t.get("output") or t.get("reason")) for t in stored.turns] == [
        (0, "task one", "ok", "answer one"),
        (1, "task two", "withheld", "no secrets"),
    ]
    [lead] = await sessions.list(agent="lead")
    assert lead.get("retention") == "1d", "a member's own retention wins over the crew's"
    assert helper.get("identity") == lead.get("identity") and (helper.get("identity") or {}).get("crew")
    lead_turns = await sessions.load(lead["id"])
    assert lead_turns is not None and lead_turns.turns[0].get("costUsd") == 0.75


def _native_delegate(reports_usage: bool) -> NativeDelegate:
    from types import SimpleNamespace

    session = SessionInfo(id="s", agent="helper", params={})
    policy = Policy(SimpleNamespace(hooks={}, guards={}), session, HandlerRegistry())
    meter = SessionMeter(parse_limits({}), policy)
    turns = SimpleNamespace(stored=[])

    async def append(_at: str, _text: str, result: Any) -> None:
        turns.stored.append(result)

    async def start() -> Any:
        return SimpleNamespace(append=append)

    plan = SimpleNamespace(policy=policy, params={}, limits=meter)
    return NativeDelegate("helper", NativeSession(plan, start), reports_usage)  # type: ignore[arg-type]


async def test_a_native_delegate_reports_its_own_cost_informationally_never_on_the_budget_counted_field() -> None:
    delegate = _native_delegate(reports_usage=True)
    assert await delegate.before("task") is None
    delegate._meter.usage(ReportedUsage(cost_usd=0.3))
    reply = await delegate.after("task", "answer")
    assert (reply.status, reply.text, reply.cost_usd, reply.reported_cost_usd) == ("ok", "answer", None, 0.3)


async def test_a_native_delegate_reports_unknown_never_0_when_the_harness_cannot_attribute_its_usage() -> None:
    delegate = _native_delegate(reports_usage=False)
    assert await delegate.before("task") is None
    delegate._meter.usage(ReportedUsage(cost_usd=0.3))
    reply = await delegate.after("task", "answer")
    assert (reply.status, reply.text, reply.cost_usd, reply.reported_cost_usd) == ("ok", "answer", None, None)


async def test_a_native_delegation_a_limit_refuses_is_stored_like_a_denied_one() -> None:
    from types import SimpleNamespace

    session = SessionInfo(id="s", agent="helper", params={})
    policy = Policy(SimpleNamespace(hooks={}, guards={}), session, HandlerRegistry())
    meter = SessionMeter(parse_limits({"max_turns": 1, "on_exceeded": "end_session"}), policy)
    stored: list[Any] = []

    async def append(_at: str, _text: str, result: Any) -> None:
        stored.append(result)

    async def start() -> Any:
        return SimpleNamespace(append=append)

    delegate = NativeDelegate(
        "helper", NativeSession(SimpleNamespace(policy=policy, params={}, limits=meter), start), True
    )  # type: ignore[arg-type]
    assert await delegate.before("one") is None
    await delegate.after("one", "answer")
    refused = await delegate.before("two")
    assert refused is not None and refused.status == "limit-exceeded"
    assert [(r.status, r.limit) for r in stored] == [("ok", None), ("limit-exceeded", "max_turns")]
