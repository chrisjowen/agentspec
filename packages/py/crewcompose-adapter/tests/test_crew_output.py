import json
from pathlib import Path

import httpx
import pytest
from crew_helpers import REGISTRY, write_crew

from crewcompose_adapter import (
    Capability,
    CrewEvent,
    RemoteAgentError,
    RemoteOptions,
    RemoteSpec,
    connect_remote,
    create_crew,
)
from crewcompose_adapter.conformance import ScriptedModel
from reference_adapter import CAPABILITIES, ReferenceAdapter


class NativeOutputAdapter(ReferenceAdapter):
    """Declares `output.json` native, to check a native sub-agent still uses the emulated `respond` tool."""

    capabilities = {**CAPABILITIES, "output.json": Capability("native", "native, for this test")}


async def test_native_subagent_always_uses_the_emulated_respond_tool_even_when_its_adapter_declares_output_native(
    tmp_path: Path,
) -> None:
    (tmp_path / "lead.yaml").write_text("spec: agent/v1\nname: lead\nprompt: Lead.\n", encoding="utf-8")
    (tmp_path / "helper.yaml").write_text(
        "spec: agent/v1\nname: helper\nprompt: Helper.\noutput:\n  schema: { type: object, required: [verdict], properties: { verdict: { type: string } } }\n",
        encoding="utf-8",
    )
    path = write_crew(
        tmp_path,
        {
            "pattern": "orchestrator@1",
            "members": {"lead": {"agent": "file:./lead.yaml"}, "helper": {"agent": "file:./helper.yaml"}},
            "orchestrator": {"lead": "lead"},
        },
        {},
    )
    model = ScriptedModel()
    model.push(
        [
            {"tool_calls": [{"name": "helper", "args": {"prompt": "task"}}]},
            {"tool_calls": [{"name": "respond", "args": {"verdict": "ok"}}]},
            {"text": "Helper answered."},
            {"text": "Done."},
        ]
    )
    crew = await create_crew(path, NativeOutputAdapter(model), registry=REGISTRY)
    result = await crew.run("go")
    assert result.text == "Done."
    assert any("Helper answered." in s for s in model.seen), model.seen
    assert not any("withheld" in s for s in model.seen), model.seen


async def test_a_crew_member_answering_null_yields_an_output_event_with_output_none(tmp_path: Path) -> None:
    (tmp_path / "a.yaml").write_text(
        "spec: agent/v1\nname: a\nprompt: A.\noutput:\n  schema: { type: [object, 'null'] }\n", encoding="utf-8"
    )
    path = write_crew(
        tmp_path,
        {
            "pattern": "committee@1",
            "members": {"a": {"agent": "file:./a.yaml"}},
            "committee": {"rounds": 1},
            "outcome": {"by": "last"},
        },
        {},
    )
    model = ScriptedModel()
    model.push([{"tool_calls": [{"name": "respond", "args": {"value": None}}]}, {"text": "Done."}])
    crew = await create_crew(path, ReferenceAdapter(model), registry=REGISTRY)
    events: list[CrewEvent] = []
    try:
        result = await crew.run("go", on_event=events.append)
    finally:
        await crew.close()
    assert result.status == "ok"
    output_events = [e for e in events if e.type == "output"]
    assert len(output_events) == 1
    assert output_events[0].output is None


async def test_a_plain_http_agent_answering_a_present_null_output_is_not_an_error() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        if body["input"] == "no output":
            return httpx.Response(200, json={"status": "ok"})
        return httpx.Response(200, json={"output": None})

    options = RemoteOptions(http=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    connection = await connect_remote(RemoteSpec("http", url="http://agent/json"), options)
    reply = await connection.send("null please")
    assert reply.text == "null"
    assert reply.output is None
    with pytest.raises(RemoteAgentError, match='answered JSON without an "output"'):
        await connection.send("no output")


async def test_a_crew_member_answering_a_present_null_output_over_http_yields_an_output_event(tmp_path: Path) -> None:
    def null_output(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"output": None})

    path = write_crew(
        tmp_path,
        {
            "pattern": "committee@1",
            "members": {"r": {"remote": {"protocol": "http", "url": "http://agent/json"}}},
            "committee": {"rounds": 1},
            "outcome": {"by": "last"},
        },
        {},
    )
    options = RemoteOptions(http=httpx.AsyncClient(transport=httpx.MockTransport(null_output)))
    crew = await create_crew(path, ReferenceAdapter(ScriptedModel()), registry=REGISTRY, remote=options)
    events: list[CrewEvent] = []
    try:
        result = await crew.run("go", on_event=events.append)
    finally:
        await crew.close()
    assert result.status == "ok"
    output_events = [e for e in events if e.type == "output"]
    assert len(output_events) == 1
    assert output_events[0].output is None


async def test_a_crew_member_answering_plain_text_over_http_yields_no_output_event(tmp_path: Path) -> None:
    def plain_text(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text="Hello.")

    path = write_crew(
        tmp_path,
        {
            "pattern": "committee@1",
            "members": {"r": {"remote": {"protocol": "http", "url": "http://agent/text"}}},
            "committee": {"rounds": 1},
            "outcome": {"by": "last"},
        },
        {},
    )
    options = RemoteOptions(http=httpx.AsyncClient(transport=httpx.MockTransport(plain_text)))
    crew = await create_crew(path, ReferenceAdapter(ScriptedModel()), registry=REGISTRY, remote=options)
    events: list[CrewEvent] = []
    try:
        result = await crew.run("go", on_event=events.append)
    finally:
        await crew.close()
    assert result.status == "ok"
    assert [e for e in events if e.type == "output"] == []
