"""loop@1: iterative refinement, running any pattern again until its result meets the bar."""

from __future__ import annotations

import dataclasses
import re
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from crewcompose_adapter import (
    CrewContext,
    CrewMember,
    PatternCheck,
    PatternCheckContext,
    PatternOutcome,
    ResolvedCrew,
    UnsupportedIssue,
    block_of,
    typed_choice,
)


@dataclass(frozen=True, slots=True)
class Until:
    """The bar: the body's decision, or a word alone on the first line of its answer."""

    decision: str | None = None
    says: str | None = None


@dataclass(frozen=True, slots=True)
class _LoopBlock:
    body: Any
    max_iterations: int
    until: Until | None


def _loop_block(crew: ResolvedCrew) -> _LoopBlock:
    block = block_of(crew)
    until = block.get("until") if isinstance(block.get("until"), dict) else {}
    bar = None
    if isinstance(until.get("decision"), str):
        bar = Until(decision=until["decision"])
    elif isinstance(until.get("says"), str):
        bar = Until(says=until["says"])
    max_iterations = block.get("max_iterations")
    return _LoopBlock(block.get("body"), max_iterations if isinstance(max_iterations, int) else 1, bar)


def meets(outcome: PatternOutcome, until: Until | None) -> bool:
    """Whether an iteration's outcome meets the bar. `says` reads a typed `verdict` (or `decision`) field first, then the answer's first line."""
    if until is None:
        return False
    if until.decision is not None:
        return outcome.decision == until.decision
    typed = typed_choice(outcome.output)
    if typed is not None:
        return typed.lower() == (until.says or "").lower()
    first = re.sub(r"[.!:]+$", "", (outcome.answer or "").split("\n")[0].strip())
    return first.lower() == (until.says or "").lower()


def iteration_input(input: str, n: int, max: int, previous: PatternOutcome | None) -> str:
    """The input for iteration `n`: the crew's input, then the previous result and the notes kept with it."""
    if previous is None:
        return input
    answer = previous.answer or ""
    notes = "".join(f"\n\n{key}:\n{text}" for key, text in (previous.outputs or {}).items() if text != answer)
    return f"{input}\n\nThis is iteration {n} of {max}. Improve on the previous result.\n\nThe previous result:\n{answer}{notes}"


class Loop:
    """loop@1: the body runs on the input, then again on the input with its previous result (and
    that result's notes, such as review@1's critique), until the result meets `until`, a guard on
    `on_iteration_end` escalates, or `max_iterations` is reached."""

    id = "loop"
    major = 1

    def check(self, crew: ResolvedCrew, members: Sequence[CrewMember], adapters: PatternCheckContext) -> PatternCheck:
        block = _loop_block(crew)
        issues: list[UnsupportedIssue] = []
        if crew.limits.max_rounds is not None and block.max_iterations > crew.limits.max_rounds:
            issues.append(
                UnsupportedIssue(
                    "crew.limits",
                    "/loop/max_iterations",
                    f"{block.max_iterations} iterations exceed limits.max_rounds ({crew.limits.max_rounds})",
                )
            )
        return PatternCheck([], issues)

    async def run(self, context: CrewContext) -> PatternOutcome:
        block = _loop_block(context.crew)
        last: PatternOutcome | None = None
        met = False
        iteration = 0
        while iteration < block.max_iterations and not met:
            iteration += 1
            last = await context.run_unit(
                block.body, iteration_input(context.input, iteration, block.max_iterations, last), round=iteration
            )
            met = meets(last, block.until)
            data: dict[str, Any] = {"iteration": iteration, "met": met}
            if last.decision is not None:
                data = {"iteration": iteration, "decision": last.decision, "met": met}
            end = await context.emit("on_iteration_end", data)
            # A guard that denies escalates: the bar is met, as the guard decided.
            if end.verdict == "deny":
                met = True
        assert last is not None
        outcome = dataclasses.replace(last, outputs={**(last.outputs or {}), "iterations": str(iteration)})
        if block.until is not None and not met:
            outcome.status = "no-decision"
        return outcome


loop = Loop()
#: The strategy this package provides, found by create_crew when the package is installed.
pattern = loop

__all__ = ["Loop", "Until", "iteration_input", "loop", "meets", "pattern"]
