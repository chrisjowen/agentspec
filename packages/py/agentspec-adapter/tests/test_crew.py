import asyncio
import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from agentspec import DirectoryRegistry
from agentspec_adapter import (
    BindingError,
    Capability,
    CrewEvent,
    CrewLimitError,
    HarnessTurn,
    McpCallResult,
    McpTool,
    PatternRegistry,
    RemoteAgentError,
    RemoteOptions,
    RemoteSpec,
    SessionPlan,
    connect_remote,
    create_crew,
    crew_capability_table,
    parse_duration,
    pattern_package,
    register_pattern,
    remote_spec,
    standard_patterns,
    task_argument,
)
from agentspec_adapter.conformance import REGISTRY_DIR, ScriptedModel, start_fake_remote
from reference_adapter import CAPABILITIES, CREW, ReferenceAdapter, ReferenceSession

REGISTRY = DirectoryRegistry(REGISTRY_DIR, default_registry="agentspec")


def test_durations_and_remote_specs() -> None:
    assert [parse_duration(d) for d in ("500ms", "30s", "15m", "2h")] == [500, 30_000, 900_000, 7_200_000]
    with pytest.raises(ValueError):
        parse_duration("0s")
    spec = remote_spec(
        {
            "protocol": "a2a",
            "card": "https://x/card",
            "auth": {"bearer": "${secret:T}"},
            "headers": {"X": 1},
            "timeout": "2s",
        }
    )
    assert spec == RemoteSpec(
        protocol="a2a", headers={"X": "1"}, card="https://x/card", bearer="${secret:T}", timeout_ms=2_000
    )


def test_pattern_discovery() -> None:
    assert PatternRegistry().get("loop", 1) is None
    found = standard_patterns().get("loop", 1)
    assert found is not None and found.id == "loop"
    assert standard_patterns().get("no-such-pattern", 1) is None
    echo = type("Echo", (), {"id": "echo-test", "major": 1})()
    register_pattern(echo)
    assert standard_patterns().get("echo-test", 1) is echo
    assert PatternRegistry().get("echo-test", 1) is None
    assert pattern_package("loop") == "agentspec-pattern-loop"


async def test_a_pattern_with_no_installed_package_names_the_package(tmp_path: Path) -> None:
    (tmp_path / "a.yaml").write_text("spec: agent/v1\nname: a\nprompt: A.\n")
    (tmp_path / "debate").mkdir()
    (tmp_path / "debate/pattern.yaml").write_text(
        "spec: pattern/v1\nid: debate\nversion: 1.0.0\nblock: debate\nschema: {}\n"
    )
    crew = {
        "spec": "crew/v1",
        "name": "c",
        "pattern": "loop@1",
        "members": {"a": {"agent": "file:./a.yaml"}},
        "loop": {"max_iterations": 2, "body": {"pattern": "file:./debate", "debate": {}}},
    }
    (tmp_path / "crew.yaml").write_text(json.dumps(crew))
    with pytest.raises(
        BindingError,
        match=r"no runner is registered for pattern debate@1 \(file:\./debate\); install agentspec-pattern-debate",
    ):
        await create_crew(tmp_path / "crew.yaml", ReferenceAdapter(ScriptedModel()), registry=REGISTRY)


def test_task_argument() -> None:
    assert (
        task_argument({"properties": {"q": {"type": "string"}, "n": {"type": "number"}}, "required": ["q", "n"]}) == "q"
    )
    assert task_argument({"properties": {"topic": {"type": "string"}, "prompt": {"type": "string"}}}) == "prompt"
    assert (
        task_argument({"properties": {"a": {"type": "string"}, "b": {"type": "string"}}, "required": ["a", "b"]})
        is None
    )
    assert task_argument({"properties": {"only": {"type": "string"}}}) == "only"


def test_crew_capability_table() -> None:
    table = crew_capability_table(CREW)
    assert (
        table.splitlines()[2]
        == "| `native_subagents` | yes | Runs crew delegates as the harness's own sub-agents (orchestrator@1). |"
    )
    assert len(table.splitlines()) == 7


def write_crew(tmp_path: Path, crew: dict[str, Any], agents: dict[str, str]) -> Path:
    for name, prompt in agents.items():
        (tmp_path / f"{name}.yaml").write_text(f"spec: agent/v1\nname: {name}\nprompt: {prompt}\n", encoding="utf-8")
    path = tmp_path / "crew.yaml"
    path.write_text(json.dumps({"spec": "crew/v1", "name": "test-crew", **crew}), encoding="utf-8")
    return path


class SlowAdapter(ReferenceAdapter):
    async def create_session(self, plan: SessionPlan) -> ReferenceSession:
        session = await super().create_session(plan)

        async def send(text: str) -> str:
            await asyncio.sleep(5)
            return "late"

        session.send = send  # type: ignore[method-assign]
        return session


async def test_a_crew_past_its_timeout_fails(tmp_path: Path) -> None:
    path = write_crew(
        tmp_path,
        {
            "pattern": "orchestrator@1",
            "members": {"lead": {"agent": "file:./lead.yaml"}},
            "orchestrator": {"lead": "lead"},
            "limits": {"timeout": "50ms"},
        },
        {"lead": "Lead."},
    )
    crew = await create_crew(path, SlowAdapter(ScriptedModel()), registry=REGISTRY)
    with pytest.raises(CrewLimitError, match="timeout"):
        await crew.run("go")


class SlowDelegatingAdapter(ReferenceAdapter):
    async def create_session(self, plan: SessionPlan) -> ReferenceSession:
        session = await super().create_session(plan)
        if plan.agent.name != "lead":
            return session
        inner = session.send

        async def send(text: str) -> str:
            await asyncio.sleep(5)
            return await inner(text)

        session.send = send  # type: ignore[method-assign]
        return session


async def test_a_crew_past_its_timeout_starts_no_further_delegate(tmp_path: Path) -> None:
    path = write_crew(
        tmp_path,
        {
            "pattern": "orchestrator@1",
            "members": {"lead": {"agent": "file:./lead.yaml"}, "helper": {"agent": "file:./helper.yaml"}},
            "orchestrator": {"lead": "lead", "mode": "coordinated"},
            "limits": {"timeout": "50ms"},
        },
        {"lead": "Lead.", "helper": "Helper."},
    )
    model = ScriptedModel()
    model.push([{"tool_calls": [{"name": "helper", "args": {"prompt": "do it"}}]}])
    crew = await create_crew(path, SlowDelegatingAdapter(model), registry=REGISTRY)
    with pytest.raises(CrewLimitError, match="timeout"):
        await crew.run("go")
    assert "Helper." not in model.system_prompts


class NativeOutputAdapter(ReferenceAdapter):
    """Declares `output.json` native, to check a native sub-agent still uses the emulated `respond` tool."""

    capabilities = {**CAPABILITIES, "output.json": Capability("native", "native, for this test")}


async def test_native_subagent_always_uses_the_emulated_respond_tool_even_when_its_adapter_declares_output_native(tmp_path: Path) -> None:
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
    (tmp_path / "a.yaml").write_text("spec: agent/v1\nname: a\nprompt: A.\noutput:\n  schema: { type: [object, 'null'] }\n", encoding="utf-8")
    path = write_crew(
        tmp_path,
        {"pattern": "committee@1", "members": {"a": {"agent": "file:./a.yaml"}}, "committee": {"rounds": 1}, "outcome": {"by": "last"}},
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


class CostlyAdapter(ReferenceAdapter):
    crew = {**CREW, "cost_reporting": True}

    async def create_session(self, plan: SessionPlan) -> ReferenceSession:
        session = await super().create_session(plan)
        inner = session.send

        async def send(text: str) -> HarnessTurn:
            return HarnessTurn(await inner(text), cost_usd=0.75)

        session.send = send  # type: ignore[method-assign]
        return session


async def test_a_budget_counts_reported_cost(tmp_path: Path) -> None:
    path = write_crew(
        tmp_path,
        {
            "pattern": "committee@1",
            "members": {"a": {"agent": "file:./a.yaml"}, "b": {"agent": "file:./b.yaml"}},
            "committee": {"rounds": 1},
            "outcome": {"by": "last"},
            "limits": {"budget_usd": 0.5},
        },
        {"a": "A.", "b": "B."},
    )
    model = ScriptedModel()
    model.push([{"text": "A says yes."}])
    crew = await create_crew(path, CostlyAdapter(model), registry=REGISTRY)
    result = await crew.run("Ship it?")
    assert result.cost_usd == 0.75
    # b was never asked: the budget was spent after a's answer.
    assert [f"{m.from_}->{m.to}" for m in result.transcript] == ["coordinator->a", "a->coordinator"]


async def test_streams_a_remote_member_over_a2a(tmp_path: Path) -> None:
    remote = await start_fake_remote()
    try:
        path = write_crew(
            tmp_path,
            {
                "pattern": "committee@1",
                "members": {"r": {"remote": {"protocol": "a2a", "card": f"{remote.url}/.well-known/agent-card.json"}}},
                "committee": {"rounds": 1},
                "outcome": {"by": "last"},
            },
            {},
        )
        crew = await create_crew(path, ReferenceAdapter(ScriptedModel()), registry=REGISTRY)
        events: list[CrewEvent] = []
        try:
            result = await crew.run("Widgets?", on_event=events.append)
        finally:
            await crew.close()
        assert crew.members[0].description == "Deep research on a topic (a conformance fixture)."
        assert result.text.startswith('Remote findings on "Widgets?"')
        deltas = [e.text for e in events if e.type == "delta"]
        assert len(deltas) == 2 and "".join(deltas) == result.text
        assert [r["method"] for r in await remote.received()] == ["message/stream"]
    finally:
        await remote.stop()


async def test_http_and_mcp_remotes() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        if request.url.path == "/text":
            return httpx.Response(200, text=f"plain {body['input']}")
        return httpx.Response(200, json={"output": f"json {body['input']}", "context_id": "c1"})

    options = RemoteOptions(http=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    connection = await connect_remote(RemoteSpec("http", url="http://agent/json"), options)
    assert (await connection.send("hi")).context_id == "c1"
    assert (
        await (await connect_remote(RemoteSpec("http", url="http://agent/text"), options)).send("hi")
    ).text == "plain hi"

    calls: list[tuple[str, dict[str, Any]]] = []

    class FakeMcp:
        async def list_tools(self) -> list[McpTool]:
            return [
                McpTool(
                    "research",
                    "Researches.",
                    {"type": "object", "properties": {"question": {"type": "string"}}, "required": ["question"]},
                )
            ]

        async def call_tool(self, name: str, args: dict[str, Any], timeout: float | None = None) -> McpCallResult:
            calls.append((name, args))
            return McpCallResult("found it")

        async def close(self) -> None:
            pass

    async def connect(url: str, headers: dict[str, str]) -> FakeMcp:
        assert headers == {"Authorization": "Bearer t"}
        return FakeMcp()

    mcp = await connect_remote(
        RemoteSpec("mcp", url="http://mcp", tool="research", bearer="t"), RemoteOptions(mcp=connect)
    )
    assert mcp.description == "Researches."
    assert (await mcp.send("why?")).text == "found it"
    assert calls == [("research", {"question": "why?"})]
    with pytest.raises(RemoteAgentError, match='no tool "nope"'):
        await connect_remote(
            RemoteSpec("mcp", url="http://mcp", tool="nope"), RemoteOptions(mcp=lambda url, headers: _ready(FakeMcp()))
        )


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
        {"pattern": "committee@1", "members": {"r": {"remote": {"protocol": "http", "url": "http://agent/json"}}}, "committee": {"rounds": 1}, "outcome": {"by": "last"}},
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
        {"pattern": "committee@1", "members": {"r": {"remote": {"protocol": "http", "url": "http://agent/text"}}}, "committee": {"rounds": 1}, "outcome": {"by": "last"}},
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


async def _ready(value: Any) -> Any:
    return value


async def test_mcp_remote_over_streamable_http() -> None:
    import socket

    import uvicorn
    from mcp.server.fastmcp import FastMCP

    server_app = FastMCP("remote-research")

    @server_app.tool()
    def research(question: str) -> str:
        """Researches a question."""
        return f"answer to {question}"

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    server = uvicorn.Server(
        uvicorn.Config(server_app.streamable_http_app(), host="127.0.0.1", port=port, log_level="error")
    )
    serving = asyncio.create_task(server.serve())
    try:
        while not server.started:
            await asyncio.sleep(0.02)
        connection = await connect_remote(RemoteSpec("mcp", url=f"http://127.0.0.1:{port}/mcp", tool="research"))
        assert connection.description == "Researches a question."
        assert (await connection.send("why?")).text == "answer to why?"
        # The client's transport belongs to a task of its own, so it closes from any task.
        await asyncio.create_task(connection.close())
    finally:
        server.should_exit = True
        await serving


def test_loads_the_example_crews() -> None:
    from agentspec import parse_handler_catalog, parse_yaml
    from agentspec_adapter import load_crew

    root = REGISTRY_DIR.parent
    handlers = parse_handler_catalog(parse_yaml((root / "examples/handlers.yaml").read_text("utf-8")).value).catalog
    review = load_crew(root / "examples/design-review/crew.yaml", registry=REGISTRY, handlers=handlers)
    assert [(m.name, m.kind) for m in review.members] == [
        ("security", "local"),
        ("ux", "local"),
        ("product", "local"),
        ("chair", "local"),
    ]
    assert review.members[0].ref == "agent://agentspec/security-reviewer@1"  # type: ignore[union-attr]
    assert (review.outcome.by, review.outcome.report_by, review.limits.max_rounds, review.limits.timeout_ms) == (
        "vote",
        "chair",
        4,
        900_000,
    )
    mixed = load_crew(root / "examples/mixed-crew/crew.yaml", registry=REGISTRY, handlers=handlers)
    assert [m.kind for m in mixed.members] == ["local", "remote", "remote"]


async def test_crew_target_sees_a_members_otel_endpoint(tmp_path: Path) -> None:
    """The crew's own target is bound with the member's otel block, so crew spans export to the same place."""
    from agentspec_adapter import InstrumentedTarget

    seen: list[InstrumentedTarget] = []

    class Probe:
        name = "probe"

        def bind(self, target: InstrumentedTarget) -> None:
            seen.append(target)
            return None

    (tmp_path / "lead.yaml").write_text(
        'spec: agent/v1\nname: lead\nprompt: Lead.\nextensions: [otel@1]\notel:\n  endpoint: "${secret:OTLP_URL}"\n',
        encoding="utf-8",
    )
    path = tmp_path / "crew.yaml"
    path.write_text(
        json.dumps(
            {
                "spec": "crew/v1",
                "name": "test-crew",
                "pattern": "orchestrator@1",
                "members": {"lead": {"agent": "file:./lead.yaml"}},
                "orchestrator": {"lead": "lead"},
            }
        ),
        encoding="utf-8",
    )
    await create_crew(
        path,
        ReferenceAdapter(ScriptedModel()),
        registry=REGISTRY,
        instrumentation=[Probe()],
        secrets=lambda name: "http://localhost:4318",
    )
    crew_target = next((t for t in seen if t.kind == "crew"), None)
    assert crew_target is not None, f"no crew target in {[t.kind for t in seen]}"
    assert crew_target.blocks["otel"]["endpoint"] == "${secret:OTLP_URL}"
