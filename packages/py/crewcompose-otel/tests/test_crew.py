from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from crewcompose_adapter import Decision, InstrumentedTarget, PolicyEvent, PolicyTrace, SessionInfo, SessionParent
from crewcompose_otel import Providers, otel


def emit(observer, session: SessionInfo, name: str, verdict: str = "allow", **subject) -> None:
    observer(PolicyTrace(PolicyEvent(name=name, data={}, session=session, **subject), Decision(verdict)))  # type: ignore[arg-type]


def test_nests_members_and_messages_under_the_crew_run() -> None:
    spans = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(spans))
    instrumentation = otel(Providers(tracer_provider=provider))
    crew = instrumentation.bind(InstrumentedTarget("crew", "review", lambda name: None))
    member = instrumentation.bind(InstrumentedTarget("agent", "writer", lambda name: None))
    assert crew is not None and member is not None
    run = SessionInfo("run-1", "review", {})
    writer = SessionInfo("run-1:writer", "writer", {}, SessionParent("run-1"))
    emit(crew, run, "on_crew_start")
    emit(crew, run, "before_message", from_="lead", to="writer")
    emit(member, writer, "on_session_start")
    emit(member, writer, "before_turn")
    emit(member, writer, "after_turn")
    emit(crew, run, "after_message", from_="writer", to="lead")
    emit(crew, run, "on_round_end")
    emit(crew, run, "before_message", "deny", from_="lead", to="critic")
    emit(member, writer, "on_session_end")
    emit(crew, run, "on_crew_end")

    finished = {s.name: s for s in spans.get_finished_spans()}
    root = finished["crew review"]
    assert finished["session writer"].parent.span_id == root.context.span_id
    assert finished["message lead -> writer"].parent.span_id == root.context.span_id
    assert finished["event on_round_end"].parent.span_id == root.context.span_id
    assert finished["invoke_agent writer"].parent.span_id == finished["session writer"].context.span_id
    assert finished["message lead -> critic"].attributes["crewcompose.before_message.verdict"] == "deny"
    assert len({s.context.trace_id for s in finished.values()}) == 1
