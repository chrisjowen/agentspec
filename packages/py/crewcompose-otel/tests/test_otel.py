import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

import pytest
from opentelemetry.sdk.logs import LoggerProvider
from opentelemetry.sdk.logs.export import InMemoryLogRecordExporter, SimpleLogRecordProcessor
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import InMemoryMetricReader
from opentelemetry.sdk.trace import ReadableSpan, TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from crewcompose_adapter import (
    BindingError,
    GuardDecision,
    HandlerRegistry,
    InstrumentedTarget,
    create_agent,
    default_instrumentation,
    otel_wanted,
)
from crewcompose_otel import OtelInstrumentation, Providers, otel, otel_settings
from otel_helpers import REGISTRY, UsageAdapter, write

AGENT = """spec: agent/v1
name: researcher
version: 1.2.0
extensions: [otel@1]
prompt: You research things.
model: { prefer: [claude-opus] }
otel:
  service_name: research-service
tools:
  lookup:
    type: function
    description: Look something up.
  drop_table:
    type: function
    description: Drop a table.
guards:
  before_tool_call:
    - handler: no-drop
      match: { tool: "drop_*" }
"""

SCRIPT = [
    {"tool_calls": [{"name": "lookup", "args": {"q": "otel"}}, {"name": "drop_table", "args": {"name": "users"}}]},
    {"text": "Found it."},
]
TOOLS = {"lookup": lambda args, ctx: "OpenTelemetry is a CNCF project", "drop_table": lambda args, ctx: "dropped"}


def guards() -> HandlerRegistry:
    return HandlerRegistry().guard(
        "no-drop", lambda event, config: GuardDecision("deny", "dropping tables is not allowed")
    )


class Memory:
    """An otel instrumentation over in-memory exporters."""

    def __init__(self, capture_content: bool | None = None) -> None:
        self.spans = InMemorySpanExporter()
        self.logs = InMemoryLogRecordExporter()
        self.reader = InMemoryMetricReader()
        tracer_provider = TracerProvider()
        tracer_provider.add_span_processor(SimpleSpanProcessor(self.spans))
        logger_provider = LoggerProvider()
        logger_provider.add_log_record_processor(SimpleLogRecordProcessor(self.logs))
        providers = Providers(tracer_provider, MeterProvider(metric_readers=[self.reader]), logger_provider)
        self.instrumentation = otel(providers, capture_content=capture_content)

    def metrics(self) -> dict[str, list]:
        data = self.reader.get_metrics_data()
        return {
            m.name: list(m.data.data_points)
            for rm in data.resource_metrics
            for sm in rm.scope_metrics
            for m in sm.metrics
        }


def by_name(spans: tuple[ReadableSpan, ...], name: str) -> ReadableSpan:
    found = [s for s in spans if s.name == name]
    assert found, f"no span {name!r} in {[s.name for s in spans]}"
    return found[0]


def parent_of(span: ReadableSpan) -> int | None:
    return span.parent.span_id if span.parent else None


async def run(path: Path, memory: Memory, **kwargs) -> None:
    agent = await create_agent(
        path,
        UsageAdapter(SCRIPT),
        registry=REGISTRY,
        handlers=guards(),
        tools=TOOLS,
        instrumentation=[memory.instrumentation],
        **kwargs,
    )
    result = await agent.run("What is OpenTelemetry?")
    assert result.status == "ok"


async def test_records_session_turn_model_tool_and_guard_spans(tmp_path: Path) -> None:
    memory = Memory()
    await run(write(tmp_path, {"config.yaml": AGENT}), memory)
    spans = memory.spans.get_finished_spans()
    session = by_name(spans, "session researcher")
    turn = by_name(spans, "invoke_agent researcher")
    chat = by_name(spans, "chat claude-test-1")
    lookup = by_name(spans, "execute_tool lookup")
    drop = by_name(spans, "execute_tool drop_table")
    guard = by_name(spans, "guard no-drop")

    assert parent_of(session) is None
    assert parent_of(turn) == session.context.span_id
    assert parent_of(chat) == turn.context.span_id
    assert parent_of(lookup) == turn.context.span_id
    assert parent_of(guard) == drop.context.span_id
    assert len({s.context.trace_id for s in spans}) == 1

    assert turn.attributes["gen_ai.operation.name"] == "invoke_agent"
    assert turn.attributes["gen_ai.agent.name"] == "researcher"
    assert turn.attributes["gen_ai.agent.version"] == "1.2.0"
    assert chat.attributes["gen_ai.request.model"] == "claude-opus"
    assert chat.attributes["gen_ai.response.model"] == "claude-test-1"
    assert chat.attributes["gen_ai.usage.input_tokens"] == 12
    assert chat.attributes["gen_ai.usage.output_tokens"] == 5
    assert turn.attributes["crewcompose.cost.usd"] == 0.01
    assert lookup.attributes["gen_ai.tool.type"] == "function"
    assert drop.attributes["crewcompose.before_tool_call.verdict"] == "deny"
    assert "crewcompose.before_tool_call.reason" not in drop.attributes, "no denial reason unless capture_content"
    assert guard.attributes["crewcompose.guard.verdict"] == "deny"
    assert "crewcompose.guard.reason" not in guard.attributes, "no guard reason unless capture_content"
    assert "gen_ai.tool.call.arguments" not in lookup.attributes


async def test_writes_genai_metrics_and_a_log_record_per_event(tmp_path: Path) -> None:
    memory = Memory()
    await run(write(tmp_path, {"config.yaml": AGENT}), memory)
    metrics = memory.metrics()
    tokens = sorted((p.attributes["gen_ai.token.type"], p.sum) for p in metrics["gen_ai.client.token.usage"])
    assert tokens == [("input", 12), ("output", 5)]
    assert "gen_ai.client.operation.duration" in metrics
    assert [(p.attributes["crewcompose.guard.handler"], p.value) for p in metrics["crewcompose.guard.denials"]] == [
        ("no-drop", 1)
    ]
    assert metrics["crewcompose.cost"][0].value == 0.01

    records = [r.log_record for r in memory.logs.get_finished_logs()]
    assert [r.event_name for r in records] == [
        "crewcompose.on_session_start",
        "crewcompose.before_turn",
        "crewcompose.before_tool_call",
        "crewcompose.after_tool_call",
        "crewcompose.before_tool_call",
        "crewcompose.before_response",
        "crewcompose.after_turn",
        "crewcompose.on_session_end",
    ]
    assert records[4].severity_text == "WARN"
    assert "crewcompose.reason" not in records[4].attributes, "no reason in the log unless capture_content"
    assert records[4].body == "before_tool_call denied", "no reason in the body unless capture_content"
    assert records[4].trace_id


async def test_captures_content_only_when_asked(tmp_path: Path) -> None:
    memory = Memory()
    await run(
        write(tmp_path, {"config.yaml": AGENT.replace("  service_name: research-service", "  capture_content: true")}),
        memory,
    )
    spans = memory.spans.get_finished_spans()
    lookup = by_name(spans, "execute_tool lookup")
    assert lookup.attributes["gen_ai.tool.call.arguments"] == '{"q": "otel"}'
    assert lookup.attributes["gen_ai.tool.call.result"] == "OpenTelemetry is a CNCF project"
    messages = json.loads(by_name(spans, "invoke_agent researcher").attributes["gen_ai.input.messages"])
    assert messages == [{"role": "user", "parts": [{"type": "text", "content": "What is OpenTelemetry?"}]}]
    drop = by_name(spans, "execute_tool drop_table")
    guard = by_name(spans, "guard no-drop")
    assert drop.attributes["crewcompose.before_tool_call.reason"] == "dropping tables is not allowed"
    assert guard.attributes["crewcompose.guard.reason"] == "dropping tables is not allowed"
    records = [r.log_record for r in memory.logs.get_finished_logs()]
    denied = next(
        r
        for r in records
        if r.event_name == "crewcompose.before_tool_call" and r.attributes["crewcompose.verdict"] == "deny"
    )
    assert denied.attributes["crewcompose.reason"] == "dropping tables is not allowed"
    assert denied.body == "before_tool_call denied: dropping tables is not allowed"


async def test_always_keeps_the_handler_name_and_gates_hook_error_text(tmp_path: Path) -> None:
    path = write(
        tmp_path,
        {"config.yaml": "spec: agent/v1\nname: hooked\nprompt: Hi.\nhooks:\n  before_turn:\n    - handler: boom\n"},
    )

    def boom(event: object, config: object) -> None:
        raise RuntimeError("secret request payload leaked here")

    for capture_content in (False, True):
        memory = Memory(capture_content=capture_content)
        handlers = HandlerRegistry().hook("boom", boom)
        agent = await create_agent(
            path,
            UsageAdapter([{"text": "ok"}]),
            handlers=handlers,
            instrumentation=[memory.instrumentation],
            on_hook_error=lambda failure: None,
        )
        await agent.run("go")
        records = [r.log_record for r in memory.logs.get_finished_logs()]
        turn = next(r for r in records if r.event_name == "crewcompose.before_turn")
        assert turn.attributes["crewcompose.hooks.failed.count"] == 1
        failed = turn.attributes["crewcompose.hooks.failed"]
        assert failed[0].startswith("boom"), "the handler name is always present"
        assert ("secret request payload leaked here" in failed[0]) == capture_content, (
            "the error text only appears when capture_content is on"
        )


async def test_nests_a_sub_agent_under_its_tool_call(tmp_path: Path) -> None:
    path = write(
        tmp_path,
        {
            "config.yaml": "spec: agent/v1\nname: lead\nprompt: Lead.\ntools:\n  helper:\n    type: agent\n    description: Helps.\n    ref: file:./helper.yaml\n",
            "helper.yaml": "spec: agent/v1\nname: helper\nprompt: Help.\n",
        },
    )
    memory = Memory()
    adapter = UsageAdapter(
        [{"tool_calls": [{"name": "helper", "args": {"prompt": "help me"}}]}, {"text": "helped"}, {"text": "done"}]
    )
    agent = await create_agent(path, adapter, instrumentation=[memory.instrumentation])
    await agent.run("go")
    spans = memory.spans.get_finished_spans()
    assert parent_of(by_name(spans, "session helper")) == by_name(spans, "execute_tool helper").context.span_id


async def test_exports_over_otlp_http_to_the_endpoint_the_block_names(tmp_path: Path) -> None:
    received: list[tuple[str, str | None]] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            self.rfile.read(int(self.headers.get("content-length", 0)))
            received.append((self.path, self.headers.get("x-api-key")))
            self.send_response(200)
            self.send_header("content-type", "application/x-protobuf")
            self.end_headers()

        def log_message(self, *args) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        block = '  endpoint: "${secret:OTLP_URL}"\n  headers: { x-api-key: "${secret:OTLP_KEY}" }\n  signals: { metrics: false }'
        path = write(tmp_path, {"config.yaml": AGENT.replace("  service_name: research-service", block)})
        secrets = {"OTLP_URL": f"http://127.0.0.1:{server.server_address[1]}", "OTLP_KEY": "k-123"}
        instrumentation = otel(env={})
        agent = await create_agent(
            path,
            UsageAdapter(SCRIPT),
            registry=REGISTRY,
            handlers=guards(),
            tools=TOOLS,
            secrets=secrets.get,
            instrumentation=[instrumentation],
        )
        await agent.run("go")
        instrumentation.shutdown()
    finally:
        server.shutdown()
    assert ("/v1/traces", "k-123") in received
    assert any(p == "/v1/logs" for p, _ in received)
    assert not any(p == "/v1/metrics" for p, _ in received)


async def test_fails_to_bind_when_a_secret_the_block_names_is_missing(tmp_path: Path) -> None:
    path = write(
        tmp_path, {"config.yaml": AGENT.replace("  service_name: research-service", '  endpoint: "${secret:NOPE}"')}
    )
    with pytest.raises(BindingError, match="secret NOPE"):
        await create_agent(
            path,
            UsageAdapter(SCRIPT),
            registry=REGISTRY,
            handlers=guards(),
            tools=TOOLS,
            secrets=lambda name: None,
            instrumentation=[otel(env={})],
        )


def test_the_default_is_a_no_op_without_an_endpoint() -> None:
    assert default_instrumentation([{}], {}) == []
    assert otel_wanted([{"otel": {"service_name": "x"}}], {}) is False
    assert otel_wanted([{}], {"OTEL_EXPORTER_OTLP_ENDPOINT": "http://x", "OTEL_SDK_DISABLED": "true"}) is False


def test_the_default_loads_crewcompose_otel_when_an_endpoint_is_configured() -> None:
    found = default_instrumentation([{}], {"OTEL_EXPORTER_OTLP_ENDPOINT": "http://127.0.0.1:4318"})
    assert len(found) == 1
    assert isinstance(found[0], OtelInstrumentation)
    assert otel_wanted([{"otel": {"endpoint": "${secret:X}"}}], {}) is True


def test_an_empty_endpoint_is_not_configured_not_a_relative_url() -> None:
    assert otel_wanted([{"otel": {"endpoint": ""}}], {}) is False, "a literal empty endpoint does not turn telemetry on"
    target = InstrumentedTarget("agent", "a", lambda name: "", blocks={"otel": {"endpoint": "${secret:EMPTY}"}})
    assert otel_settings(target, {}).endpoint is None, 'a secret that resolves to "" is not a configured endpoint'


def test_builds_no_pipeline_and_exports_nothing_when_an_endpoint_secret_resolves_to_empty() -> None:
    instrumentation = otel(env={})
    target = InstrumentedTarget("agent", "a", lambda name: "", blocks={"otel": {"endpoint": "${secret:EMPTY}"}})
    assert instrumentation.bind(target) is None, "no observer, so no pipeline is built or used"
