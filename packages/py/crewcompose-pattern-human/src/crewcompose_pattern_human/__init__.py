"""human@1: human in the loop, pausing for approval decided as a crew/v2 gate."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from crewcompose_adapter import (
    CrewContext,
    CrewMember,
    HumanDecision,
    HumanRequest,
    PatternCheck,
    PatternCheckContext,
    PatternOutcome,
    ResolvedCrew,
    UnsupportedIssue,
    block_of,
    gate_decision,
)


@dataclass(frozen=True, slots=True)
class _HumanBlock:
    body: Any
    question: str
    by: list[str]
    max_fixes: int
    then: Any = None


def _human_block(crew: ResolvedCrew) -> _HumanBlock:
    block = block_of(crew)
    max_fixes = block.get("max_fixes")
    return _HumanBlock(
        block.get("body"),
        block["question"] if isinstance(block.get("question"), str) else "Approve this result?",
        [str(d) for d in block["by"]] if isinstance(block.get("by"), list) else ["human"],
        max_fixes if isinstance(max_fixes, int) else 1,
        block.get("then"),
    )


@dataclass(frozen=True, slots=True)
class Decided:
    """A decision and the decider that made it (`none` when every decider passed it on)."""

    decision: HumanDecision
    by: str


async def decide(context: CrewContext, by: Sequence[str], request: HumanRequest) -> Decided:
    """Decide one approval as a crew/v2 gate: each decider in order, a `handler:<name>` gate handler
    or the host's human channel; one that answers `ask` passes it on, and when all ask it is denied."""
    passed: list[str] = []
    for decider in by:
        asked = HumanRequest(
            request.id,
            request.workflow,
            request.key,
            request.gate,
            request.question,
            request.context,
            list(passed),
            request.verdicts,
        )
        if decider == "human":
            assert context.human is not None
            result = await context.human.ask(asked)
        else:
            handler = context.handlers.get_gate(decider[len("handler:") :])
            assert handler is not None
            result = await gate_decision(handler, asked)
        if result.verdict != "ask":
            return Decided(result, decider)
        passed.append(decider)
    return Decided(HumanDecision("deny", f"every decider passed the approval on ({', '.join(passed)})"), "none")


class Human:
    """human@1: the body prepares a result and the run pauses until it is decided: approve
    continues (to `then`, when there is one), fix sends the body back with the instructions (up
    to `max_fixes` times), deny stops the run with no decision."""

    id = "human"
    major = 1

    def check(self, crew: ResolvedCrew, members: Sequence[CrewMember], adapters: PatternCheckContext) -> PatternCheck:
        block = _human_block(crew)
        issues: list[UnsupportedIssue] = []
        for i, decider in enumerate(block.by):
            if decider == "human":
                if i != len(block.by) - 1:
                    issues.append(
                        UnsupportedIssue(
                            "crew.human",
                            f"/human/by/{i}",
                            "human must be the last decider: a person never passes a decision on",
                        )
                    )
                if adapters.human is None:
                    issues.append(
                        UnsupportedIssue(
                            "crew.human",
                            f"/human/by/{i}",
                            "human@1 asks a person, but the host gave the crew no human channel",
                        )
                    )
            elif adapters.handlers is None or adapters.handlers.get_gate(decider[len("handler:") :]) is None:
                issues.append(
                    UnsupportedIssue(
                        "crew.human", f"/human/by/{i}", f'no gate handler "{decider[len("handler:") :]}" is registered'
                    )
                )
        return PatternCheck([], issues)

    async def run(self, context: CrewContext) -> PatternOutcome:
        block = _human_block(context.crew)
        input = context.input
        visit = 0
        while True:
            visit += 1
            prepared = await context.run_unit(block.body, input)
            proposal = prepared.answer or ""
            request = HumanRequest(
                f"{context.run_id}:human:{visit}",
                context.crew.name,
                context.run_id,
                "approval",
                f"{block.question}\n\n{proposal}",
                {"input": context.input, "proposal": proposal},
            )
            decided = await decide(context, block.by, request)
            decision = decided.decision
            # A guard on on_approval can veto what the deciders said.
            event: dict[str, Any] = {"visit": visit, "verdict": decision.verdict, "by": decided.by}
            if decision.reason is not None:
                event["reason"] = decision.reason
            veto = await context.emit("on_approval", event)
            if veto.verdict == "deny":
                decision = HumanDecision("deny", veto.reason or "denied by an on_approval guard")
            outputs = {
                "proposal": proposal,
                **({"instructions": decision.instructions} if decision.instructions is not None else {}),
            }
            if decision.verdict == "approve":
                if block.then is None:
                    return PatternOutcome("ok", answer=proposal, decision="approve", outputs=outputs)
                conditions = (
                    f"\n\nConditions of the approval:\n{decision.instructions}" if decision.instructions else ""
                )
                done = await context.run_unit(
                    block.then, f"{context.input}\n\nThis result was approved:\n{proposal}{conditions}"
                )
                return PatternOutcome(done.status, answer=done.answer or "", decision="approve", outputs=outputs)
            if decision.verdict == "fix" and visit <= block.max_fixes:
                guidance = decision.instructions or decision.reason or "no instructions given"
                input = f"{context.input}\n\nYour previous result was sent back for changes:\n{guidance}\n\nYour previous result:\n{proposal}"
                continue
            return PatternOutcome("no-decision", answer=proposal, decision=decision.verdict, outputs=outputs)


human = Human()
#: The strategy this package provides, found by create_crew when the package is installed.
pattern = human

__all__ = ["Decided", "Human", "decide", "human", "pattern"]
