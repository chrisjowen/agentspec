"""The observer that turns one agent's (or crew's) evaluated events into spans, metrics and logs."""

from __future__ import annotations

import json
import time
from dataclasses import dataclass, field
from typing import Any, Literal

from opentelemetry import trace
from opentelemetry.context import Context
from opentelemetry.logs import Logger, SeverityNumber
from opentelemetry.trace import Span, SpanKind, Status, StatusCode, Tracer

from crewcompose_adapter import InstrumentedTarget, PolicyObserver, PolicyTrace, SessionParent, TokenUsage

from .instruments import Instruments, attrs


@dataclass(slots=True)
class _Scope:
    """A span still open, with what finds it again."""

    kind: Literal["tool", "message"]
    span: Span
    started: int
    keys: dict[str, str | None]


@dataclass(slots=True)
class _Turn:
    span: Span
    started: int
    chat: Span | None = None
    responded: int | None = None


@dataclass(slots=True)
class _Open:
    """An agent session or a crew run with an open span."""

    span: Span
    turn: _Turn | None = None
    scopes: list[_Scope] = field(default_factory=list)


def _newest(scopes: list[_Scope], kind: str, **keys: str | None) -> _Scope | None:
    for scope in reversed(scopes):
        if scope.kind == kind and all(v is None or scope.keys.get(k) == v for k, v in keys.items()):
            return scope
    return None


def _take(scopes: list[_Scope], scope: _Scope | None) -> _Scope | None:
    if scope is not None:
        scopes.remove(scope)
    return scope


class SpanBook:
    """The spans every recorder of one instrumentation shares, by session or crew run id.

    A crew member's session nests under its crew run, and a sub-agent's under the tool call that started it.
    """

    def __init__(self) -> None:
        self.open: dict[str, _Open] = {}

    def parent_context(self, parent: SessionParent | None) -> Context:
        """The context a session or crew run started from `parent` begins in."""
        found = self.open.get(parent.id) if parent is not None else None
        if found is None:
            return Context()
        tool = (
            _newest(found.scopes, "tool", tool=parent.tool) if parent is not None and parent.tool is not None else None
        )
        span = tool.span if tool else found.turn.span if found.turn else found.span
        return trace.set_span_in_context(span, Context())


def _json(value: Any) -> str | None:
    if value is None:
        return None
    return value if isinstance(value, str) else json.dumps(value, default=str, ensure_ascii=False)


def _text(content: Any) -> list[dict[str, str]]:
    return [{"type": "text", "content": "" if content is None else str(content)}]


def recorder(
    target: InstrumentedTarget,
    book: SpanBook,
    tracer: Tracer,
    logger: Logger,
    m: Instruments,
    capture_content: bool,
) -> PolicyObserver:
    """The observer for one agent or crew: spans by session, turn, model call, tool call, guard and message."""
    agent = target.agent
    prefer = list(agent.model.prefer) if agent is not None and agent.model is not None else None
    request_model = prefer[0] if prefer else None
    if target.kind == "agent":
        identity = attrs({"gen_ai.agent.name": target.name, "gen_ai.agent.version": target.version})
    else:
        identity = {"crewcompose.crew.name": target.name}

    def start(
        name: str,
        context: Context,
        attributes: dict[str, Any],
        kind: SpanKind = SpanKind.INTERNAL,
        at: int | None = None,
    ) -> Span:
        return tracer.start_span(
            name, context=context, kind=kind, attributes=attributes, start_time=at or time.time_ns()
        )

    def within(span: Span) -> Context:
        return trace.set_span_in_context(span, Context())

    def judge(t: PolicyTrace, span: Span) -> None:
        """Child spans for each guard that judged the event, and the event's verdict on `span`."""
        at = time.time_ns()
        name = t.event.name
        for guard in t.guards:
            child = start(
                f"guard {guard.handler}",
                within(span),
                attrs(
                    {
                        "crewcompose.guard.handler": guard.handler,
                        "crewcompose.event": name,
                        "crewcompose.guard.verdict": guard.verdict,
                        "crewcompose.guard.reason": guard.reason if capture_content else None,
                    }
                ),
                at=at,
            )
            if guard.verdict == "error":
                child.set_status(Status(StatusCode.ERROR, guard.reason if capture_content else None))
            child.end(at)
            m.guard_checks.add(
                1,
                {
                    "crewcompose.guard.handler": guard.handler,
                    "crewcompose.event": name,
                    "crewcompose.guard.verdict": guard.verdict,
                },
            )
        denier = next((g for g in t.guards if g.verdict in ("deny", "error")), None)
        if denier is not None:
            m.guard_denials.add(1, {"crewcompose.guard.handler": denier.handler, "crewcompose.event": name})
        if t.approval is not None:
            span.set_attribute(f"crewcompose.{name}.approved", t.approval[1])
        if t.decision.verdict == "deny":
            span.set_attribute(f"crewcompose.{name}.verdict", "deny")
            if capture_content and t.decision.reason is not None:
                span.set_attribute(f"crewcompose.{name}.reason", t.decision.reason)
        failed = [h for h in t.hooks if not h.ok]
        if failed:
            span.set_attribute("crewcompose.hook.failures", [f"{name}:{h.handler}" for h in failed])

    def log(t: PolicyTrace, span: Span | None) -> None:
        """One log record per event, in the context of the span it belongs to."""
        e = t.event
        failed = any(g.verdict == "error" for g in t.guards) or any(not h.ok for h in t.hooks)
        denied = t.decision.verdict == "deny"
        severity = SeverityNumber.ERROR if failed else SeverityNumber.WARN if denied else SeverityNumber.INFO
        hook_failures = [h for h in t.hooks if not h.ok]
        body = (
            f"{e.name} denied: {t.decision.reason or ''}"
            if denied and capture_content
            else f"{e.name} denied"
            if denied
            else e.name
        )
        logger.emit(
            event_name=f"crewcompose.{e.name}",
            severity_number=severity,
            severity_text=severity.name,
            body=body,
            context=within(span) if span is not None else None,
            attributes={
                **identity,
                **attrs(
                    {
                        "crewcompose.event": e.name,
                        "crewcompose.session.id": e.session.id,
                        "crewcompose.verdict": t.decision.verdict,
                        "crewcompose.reason": t.decision.reason if capture_content else None,
                        "gen_ai.tool.name": e.tool,
                        "crewcompose.mcp.server": e.mcp,
                        "crewcompose.message.from": e.from_,
                        "crewcompose.message.to": e.to,
                        "crewcompose.guards": [f"{g.handler}={g.verdict}" for g in t.guards],
                        "crewcompose.hooks.failed": [
                            f"{h.handler}: {h.error or ''}" if capture_content else h.handler for h in hook_failures
                        ],
                        "crewcompose.hooks.failed.count": len(hook_failures) or None,
                        "crewcompose.data": _json(e.data) if capture_content else None,
                    }
                ),
            },
        )

    def end_turn(found: _Open, at: int) -> None:
        turn = found.turn
        if turn is None:
            return
        if turn.chat is not None:
            turn.chat.end(turn.responded or at)
        turn.span.end(at)
        m.turn_duration.record((at - turn.started) / 1e9, identity)
        found.turn = None

    def usage(span: Span, used: TokenUsage | None, cost: Any) -> None:
        if used is not None:
            for key, value in (
                ("gen_ai.response.model", used.model),
                ("gen_ai.usage.input_tokens", used.input_tokens),
                ("gen_ai.usage.output_tokens", used.output_tokens),
            ):
                if value is not None:
                    span.set_attribute(key, value)
        if isinstance(cost, int | float):
            span.set_attribute("crewcompose.cost.usd", cost)

    def open_session(t: PolicyTrace, crew: bool) -> Span:
        e = t.event
        name = f"crew {target.name}" if crew else f"session {target.name}"
        extra = attrs(
            {
                "gen_ai.conversation.id": None if crew else e.session.id,
                "crewcompose.session.id": e.session.id,
                "crewcompose.model.prefer": prefer,
            }
        )
        return start(name, book.parent_context(e.session.parent), {**identity, **extra})

    def observe(t: PolicyTrace) -> None:
        e = t.event
        sid = e.session.id
        data = e.data
        at = time.time_ns()
        found = book.open.get(sid)
        span: Span | None = None
        name = e.name

        if name in ("on_session_start", "on_crew_start"):
            span = open_session(t, name == "on_crew_start")
            m.sessions.add(1, identity)
            judge(t, span)
            if t.decision.verdict == "deny":
                span.end(at)
            else:
                book.open[sid] = _Open(span)
        elif name in ("on_session_end", "on_crew_end"):
            if found is not None:
                span = found.span
                judge(t, span)
                for key in ("reason", "status", "decision"):
                    if isinstance(data.get(key), str):
                        span.set_attribute(f"crewcompose.{key}", data[key])
                if data.get("status") == "failed":
                    span.set_status(Status(StatusCode.ERROR))
                end_turn(found, at)
                for scope in reversed(found.scopes):
                    scope.span.end(at)
                span.end(at)
                del book.open[sid]
        elif name == "before_turn":
            if found is None:
                found = book.open[sid] = _Open(open_session(t, False))
            end_turn(found, at)
            messages = json.dumps([{"role": "user", "parts": _text(data.get("input"))}]) if capture_content else None
            span = start(
                f"invoke_agent {target.name}",
                within(found.span),
                {
                    **identity,
                    **attrs(
                        {
                            "gen_ai.operation.name": "invoke_agent",
                            "gen_ai.conversation.id": sid,
                            "gen_ai.request.model": request_model,
                            "gen_ai.input.messages": messages,
                        }
                    ),
                },
            )
            judge(t, span)
            if t.decision.verdict == "deny":
                span.end(at)
            else:
                chat = start(
                    f"chat {request_model or target.name}",
                    within(span),
                    attrs({"gen_ai.operation.name": "chat", "gen_ai.request.model": request_model}),
                    SpanKind.CLIENT,
                )
                found.turn = _Turn(span, at, chat)
        elif name == "before_response":
            if found is not None and found.turn is not None:
                span = found.turn.span
                found.turn.responded = at
                judge(t, span)
                if capture_content and found.turn.chat is not None:
                    output = [{"role": "assistant", "parts": _text(data.get("response")), "finish_reason": "stop"}]
                    found.turn.chat.set_attribute("gen_ai.output.messages", json.dumps(output))
        elif name == "after_turn":
            if found is not None and found.turn is not None:
                turn = found.turn
                span = turn.span
                used = data.get("usage") if isinstance(data.get("usage"), TokenUsage) else None
                cost = data.get("cost_usd")
                judge(t, span)
                usage(span, used, cost)
                if turn.chat is not None:
                    usage(turn.chat, used, cost)
                    if used is not None and used.model:
                        turn.chat.update_name(f"chat {used.model}")
                    metric = attrs(
                        {
                            "gen_ai.operation.name": "chat",
                            "gen_ai.request.model": request_model,
                            "gen_ai.response.model": used.model if used else None,
                        }
                    )
                    m.operation_duration.record(((turn.responded or at) - turn.started) / 1e9, metric)
                    if used is not None and used.input_tokens is not None:
                        m.token_usage.record(used.input_tokens, {**metric, "gen_ai.token.type": "input"})
                    if used is not None and used.output_tokens is not None:
                        m.token_usage.record(used.output_tokens, {**metric, "gen_ai.token.type": "output"})
                if isinstance(cost, int | float):
                    m.cost.add(
                        cost, {**identity, **attrs({"gen_ai.response.model": used.model if used else request_model})}
                    )
                end_turn(found, at)
        elif name == "before_tool_call":
            parent = (found.turn.span if found.turn else found.span) if found is not None else None
            span = start(
                f"execute_tool {e.tool or 'tool'}",
                within(parent) if parent is not None else Context(),
                attrs(
                    {
                        "gen_ai.operation.name": "execute_tool",
                        "gen_ai.tool.name": e.tool,
                        "gen_ai.tool.type": "extension" if e.mcp is not None else "function",
                        "crewcompose.mcp.server": e.mcp,
                        "gen_ai.tool.call.arguments": _json(data.get("args")) if capture_content else None,
                    }
                ),
            )
            judge(t, span)
            if t.decision.verdict == "deny" or found is None:
                span.end(at)
            else:
                found.scopes.append(_Scope("tool", span, at, {"tool": e.tool, "mcp": e.mcp}))
        elif name == "after_tool_call":
            scope = (
                _take(found.scopes, _newest(found.scopes, "tool", tool=e.tool, mcp=e.mcp))
                if found is not None
                else None
            )
            span = (
                scope.span
                if scope
                else start(
                    f"execute_tool {e.tool or 'tool'}",
                    Context(),
                    attrs({"gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": e.tool}),
                )
            )
            judge(t, span)
            if data.get("is_error") is True:
                span.set_status(Status(StatusCode.ERROR, str(data.get("result") or "")[:200]))
            if capture_content:
                span.set_attribute("gen_ai.tool.call.result", _json(data.get("result")) or "")
            span.end(at)
            m.tool_duration.record(
                (at - (scope.started if scope else at)) / 1e9,
                attrs({"gen_ai.tool.name": e.tool, "error": data.get("is_error") is True}),
            )
        elif name == "before_message" and found is not None:
            message = data.get("message")
            content = getattr(message, "content", None) if message is not None else data.get("content")
            span = start(
                f"message {e.from_} -> {e.to}",
                within(found.span),
                attrs(
                    {
                        "crewcompose.message.from": e.from_,
                        "crewcompose.message.to": e.to,
                        "crewcompose.message.content": _json(content) if capture_content else None,
                    }
                ),
            )
            judge(t, span)
            if t.decision.verdict == "deny":
                span.end(at)
            else:
                found.scopes.append(_Scope("message", span, at, {"from": e.from_, "to": e.to}))
        elif name == "after_message" and found is not None:
            scope = _take(found.scopes, _newest(found.scopes, "message", **{"from": e.to, "to": e.from_}))
            if scope is not None:
                span = scope.span
                judge(t, span)
                span.end(at)
        else:
            # A round, a vote or an extension's event: a point in time under whatever is open.
            parent = (found.turn.span if found.turn else found.span) if found is not None else None
            round_ = data.get("round")
            span = start(
                f"event {name}",
                within(parent) if parent is not None else Context(),
                attrs({"crewcompose.event": name, "crewcompose.round": round_ if isinstance(round_, int) else None}),
            )
            judge(t, span)
            span.end(at)
        log(t, span or (found.span if found is not None else None))

    return observe
