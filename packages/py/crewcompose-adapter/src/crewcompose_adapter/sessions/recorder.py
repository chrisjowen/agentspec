"""What a turn did, as stored: its tool calls and guard decisions, filled secrets taken out, and replayed on resume."""

from __future__ import annotations

import copy
import json
from dataclasses import dataclass
from typing import Any, TypeVar

from ..policy import PolicyTrace
from .types import EventRecord, ToolCallRecord, TurnRecord

T = TypeVar("T")


@dataclass(frozen=True, slots=True)
class HistoryTurn:
    """One prior exchange of a resumed session, as a harness is given it."""

    input: str
    output: str


_SESSION_EVENTS = {"on_session_start", "on_session_end"}


class TurnRecorder:
    """Collects what a turn did from the session policy's traces: its tool calls and every guard decision."""

    def __init__(self) -> None:
        self._calls: list[ToolCallRecord] = []
        self._events: list[EventRecord] = []

    def observe(self, trace: PolicyTrace) -> None:
        """A PolicyObserver for the session's policy."""
        event, decision = trace.event, trace.decision
        if event.name in _SESSION_EVENTS:
            return
        if event.name == "before_tool_call" and event.tool is not None:
            call: ToolCallRecord = {
                "tool": event.tool,
                "args": copy.deepcopy(event.data.get("args") or {}),
                "verdict": decision.verdict,
            }
            if event.mcp is not None:
                call["mcp"] = event.mcp
            if decision.reason is not None:
                call["reason"] = decision.reason
            self._calls.append(call)
        elif event.name == "after_tool_call" and event.tool is not None:
            args = json.dumps(event.data.get("args") or {}, sort_keys=True, default=str)
            pending = [
                c
                for c in self._calls
                if c["tool"] == event.tool
                and c.get("mcp") == event.mcp
                and c["verdict"] == "allow"
                and "result" not in c
                and json.dumps(c["args"], sort_keys=True, default=str) == args
            ]
            if pending:
                call = pending[0]
                result = event.data.get("result")
                call["result"] = str(result) if result is not None else ""
                if event.data.get("is_error") is True:
                    call["isError"] = True
                call["resultVerdict"] = decision.verdict
        if not trace.guards:
            return
        record: EventRecord = {"event": event.name, "verdict": decision.verdict}
        if decision.reason is not None:
            record["reason"] = decision.reason
        subject = (
            event.tool if event.tool is not None else event.memory if event.memory is not None else event.knowledge
        )
        if subject is not None:
            record["subject"] = subject
        self._events.append(record)

    def take(self) -> tuple[list[ToolCallRecord], list[EventRecord]]:
        """What was recorded since the last call: (tool calls, events)."""
        out = (self._calls, self._events)
        self._calls, self._events = [], []
        return out


def redact_secrets(value: T, filled: dict[str, str]) -> T:
    """Replace every filled secret value (value → name) in a record's strings with its `${secret:NAME}` placeholder."""
    if not filled:
        return value
    if isinstance(value, str):
        text: str = value
        for secret, name in filled.items():
            text = text.replace(secret, f"${{secret:{name}}}")
        return text  # type: ignore[return-value]
    if isinstance(value, list):
        return [redact_secrets(item, filled) for item in value]  # type: ignore[return-value]
    if isinstance(value, dict):
        out: dict[str, Any] = {key: redact_secrets(item, filled) for key, item in value.items()}
        return out  # type: ignore[return-value]
    return value


def history_of(turns: list[TurnRecord]) -> list[HistoryTurn]:
    """The exchanges a resumed session replays: every turn that delivered a response, oldest first."""
    return [HistoryTurn(t["input"], t["output"]) for t in turns if t["status"] == "ok" and "output" in t]


def transcript(history: list[HistoryTurn]) -> str:
    """History as a prompt section, for harnesses that cannot be seeded with prior messages."""
    lines = [line for turn in history for line in (f"User: {turn.input}", f"Assistant: {turn.output}")]
    body = "\n\n".join(lines)
    return f"## Conversation so far\n\nThis session is resumed. Its earlier turns, oldest first:\n\n{body}"
