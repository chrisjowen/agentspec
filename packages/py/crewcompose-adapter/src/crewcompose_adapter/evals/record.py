"""An attempt's transcript (EVALS_SPEC.md §6.2), built from the policy traces every runtime produces."""

from __future__ import annotations

import json
from typing import Any

from ..policy import PolicyTrace

#: The event fields a transcript entry carries (PolicyEvent attribute, transcript key).
_SUBJECT_FIELDS = (("tool", "tool"), ("mcp", "mcp"), ("skill", "skill"), ("from_", "from"), ("to", "to"))


class Recorder:
    """Builds an attempt's transcript from the policy traces, plus the turns the runner feeds it,
    and keeps the tool calls the guards saw. Pass `observe` as the run's policy observer."""

    def __init__(self) -> None:
        self.transcript: list[dict[str, Any]] = []
        #: Each `{name, mcp?, agent, args, verdict, is_error, result?}`.
        self.tool_calls: list[dict[str, Any]] = []
        self.denied_messages: list[dict[str, Any]] = []
        self._open: list[tuple[dict[str, Any], dict[str, Any]]] = []

    def observe(self, trace: PolicyTrace) -> None:
        """A policy observer."""
        event, decision = trace.event, trace.decision
        entry: dict[str, Any] = {"type": "event", "event": event.name, "agent": event.session.agent}
        for attribute, key in _SUBJECT_FIELDS:
            if getattr(event, attribute) is not None:
                entry[key] = getattr(event, attribute)
        entry["verdict"] = decision.verdict
        if decision.asked:
            entry["asked"] = True
        if decision.reason is not None and decision.verdict == "deny":
            entry["reason"] = decision.reason
        if trace.guards:
            entry["guards"] = [{"handler": g.handler, "verdict": g.verdict} for g in trace.guards]
        self.transcript.append(entry)

        if event.name == "before_tool_call" and event.tool is not None:
            args = event.data.get("args") or {}
            where = {"mcp": event.mcp} if event.mcp is not None else {}
            call = {"name": event.tool, **where, "agent": event.session.agent, "args": args}
            call.update(verdict=decision.verdict, is_error=False)
            call_entry = {"type": "tool_call", "name": event.tool, **where, "agent": event.session.agent}
            call_entry.update(args=args, verdict=decision.verdict)
            self.tool_calls.append(call)
            self.transcript.append(call_entry)
            if decision.verdict == "allow":
                self._open.append((call, call_entry))
        elif event.name == "after_tool_call" and event.tool is not None:
            at = next(
                (
                    i
                    for i, (call, _) in enumerate(self._open)
                    if call["name"] == event.tool
                    and call.get("mcp") == event.mcp
                    and call["agent"] == event.session.agent
                ),
                None,
            )
            if at is None:
                return
            call, call_entry = self._open.pop(at)
            result = event.data.get("result")
            call["result"] = result if isinstance(result, str) else json.dumps(result, separators=(",", ":"))
            call["is_error"] = event.data.get("is_error") is True
            call_entry["result"] = call["result"] if decision.verdict == "allow" else "[withheld]"
            call_entry["is_error"] = call["is_error"]
        elif event.name == "before_message" and decision.verdict == "deny":
            self.denied_messages.append(
                {"from": str(event.from_), "to": str(event.to), "reason": decision.reason or "denied"}
            )

    def turn(self, input: Any) -> None:
        self.transcript.append({"type": "turn", "input": input})

    def response(self, fields: dict[str, Any]) -> None:
        self.transcript.append({"type": "response", **fields})

    def note(self, type: str, fields: dict[str, Any]) -> None:
        self.transcript.append({"type": type, **fields})
