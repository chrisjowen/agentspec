"""Approvals decided as gates: by gate handlers the host registers, or by a person through a human channel."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol, TypeAlias

#: A gate verdict. `ask` passes the decision on to the next decider.
GateVerdict: TypeAlias = Literal["approve", "fix", "deny", "ask"]


@dataclass(frozen=True, slots=True)
class HumanDecision:
    """What a gate decider (a handler or a person) says: a verdict, why, and for `fix` what to change."""

    verdict: GateVerdict
    reason: str | None = None
    #: Guidance for a `fix` (or conditions on an `approve`).
    instructions: str | None = None
    #: Anything else the decider returns.
    data: dict[str, Any] | None = None


@dataclass(frozen=True, slots=True)
class HumanRequest:
    """A decision as its deciders see it."""

    #: Unique per decision, stable across restarts: answer this id.
    id: str
    workflow: str
    key: str
    gate: str
    question: str
    context: dict[str, Any] = field(default_factory=dict)
    #: Deciders asked before, that passed it on.
    passed: list[str] = field(default_factory=list)
    #: The verdicts a person may give.
    verdicts: list[str] = field(default_factory=lambda: ["approve", "fix", "deny"])


#: A gate decider registered by name (`handler:<name>`).
GateHandler: TypeAlias = Callable[
    [HumanRequest, dict[str, Any]], "HumanDecision | GateVerdict | Awaitable[HumanDecision | GateVerdict]"
]


class HumanChannel(Protocol):
    """How the host reaches a person. `ask` may take hours; a channel that persists its questions
    answers a repeated `request.id` from what it already has."""

    async def ask(self, request: HumanRequest) -> HumanDecision: ...


async def gate_decision(handler: GateHandler, request: HumanRequest) -> HumanDecision:
    """Call a gate handler and read its answer as a decision."""
    result = handler(request, {})
    if asyncio.iscoroutine(result) or isinstance(result, Awaitable):
        result = await result
    return HumanDecision(result) if isinstance(result, str) else result  # type: ignore[arg-type]
