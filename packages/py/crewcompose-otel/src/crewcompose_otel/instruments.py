"""The metrics every recorder writes: the GenAI semantic conventions' two histograms, and crewcompose's own."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from opentelemetry.metrics import Counter, Histogram, Meter


@dataclass(frozen=True, slots=True)
class Instruments:
    #: gen_ai.client.token.usage: tokens per model call, by `gen_ai.token.type` (input, output).
    token_usage: Histogram
    #: gen_ai.client.operation.duration: seconds per model call.
    operation_duration: Histogram
    #: crewcompose.turn.duration: seconds per turn, guards and tool calls included.
    turn_duration: Histogram
    #: crewcompose.tool.duration: seconds per tool call.
    tool_duration: Histogram
    #: crewcompose.guard.checks: guard verdicts, by handler, event and verdict.
    guard_checks: Counter
    #: crewcompose.guard.denials: events a guard denied (or that failed and so denied), by handler and event.
    guard_denials: Counter
    #: crewcompose.cost: model spend the harness reported, in USD.
    cost: Counter
    #: crewcompose.sessions: sessions and crew runs started.
    sessions: Counter


def instruments(meter: Meter) -> Instruments:
    """Create the instruments on `meter`."""
    return Instruments(
        token_usage=meter.create_histogram(
            "gen_ai.client.token.usage", unit="{token}", description="Tokens used per model call."
        ),
        operation_duration=meter.create_histogram(
            "gen_ai.client.operation.duration", unit="s", description="Duration of a model call."
        ),
        turn_duration=meter.create_histogram(
            "crewcompose.turn.duration", unit="s", description="Duration of an agent turn."
        ),
        tool_duration=meter.create_histogram(
            "crewcompose.tool.duration", unit="s", description="Duration of a tool call."
        ),
        guard_checks=meter.create_counter("crewcompose.guard.checks", unit="{check}", description="Guard verdicts."),
        guard_denials=meter.create_counter(
            "crewcompose.guard.denials", unit="{denial}", description="Events a guard denied."
        ),
        cost=meter.create_counter("crewcompose.cost", unit="USD", description="Model spend reported by the harness."),
        sessions=meter.create_counter(
            "crewcompose.sessions", unit="{session}", description="Sessions and crew runs started."
        ),
    )


def attrs(values: dict[str, Any]) -> dict[str, Any]:
    """Attributes without the None values, so they can be written as one literal."""
    return {key: value for key, value in values.items() if value is not None}
