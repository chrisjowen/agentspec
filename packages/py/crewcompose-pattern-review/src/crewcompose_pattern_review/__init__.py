"""review@1: a generator drafts an answer and a critic passes or fails it."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from crewcompose_adapter import CrewContext, PatternOutcome, ResolvedCrew, block_of, parse_choice, typed_choice, unit_of


@dataclass(frozen=True, slots=True)
class _ReviewBlock:
    generator: Any
    critic: Any
    criteria: str | None
    passes: list[str]


def _review_block(crew: ResolvedCrew) -> _ReviewBlock:
    block = block_of(crew)
    passes = [str(p) for p in block["passes"]] if isinstance(block.get("passes"), list) else ["pass"]
    return _ReviewBlock(
        block.get("generator"),
        block.get("critic"),
        block["criteria"] if isinstance(block.get("criteria"), str) else None,
        passes,
    )


def verdict_of(outcome: PatternOutcome, options: Sequence[str]) -> str | None:
    """The verdict of a critic's outcome: its decision when it has one, else the `verdict` field of
    its typed output (a critic that declares an output), else the first verdict its answer names."""
    if outcome.decision is not None:
        return outcome.decision
    if outcome.status != "ok":
        return None
    typed = typed_choice(outcome.output, options)
    return typed.lower() if typed is not None else parse_choice(outcome.answer or "", options)


class Review:
    """review@1: the generator drafts an answer, then the critic reviews the draft and passes or
    fails it. The outcome's answer is the draft, its decision `pass` or `fail`, and both the draft
    and the critique are kept as outputs, so a loop@1 around it revises on the feedback."""

    id = "review"
    major = 1

    async def run(self, context: CrewContext) -> PatternOutcome:
        block = _review_block(context.crew)
        options = list(dict.fromkeys([*block.passes, "fail"]))
        drafted = await context.run_unit(block.generator, context.input)
        draft = drafted.answer or ""
        criteria = f" against these criteria: {block.criteria}" if block.criteria else ""
        critic = unit_of(block.critic)
        if critic is not None and critic.member is not None:
            ask = f"{context.input}\n\nReview the draft answer below{criteria}. Put {' or '.join(options)} alone on the first line, then your feedback.\n\nDraft:\n{draft}"
        else:
            ask = f"{context.input}\n\nReview this draft answer{criteria}:\n\n{draft}"
        critique = await context.run_unit(block.critic, ask, visibility="private")
        verdict = verdict_of(critique, options)
        passed = verdict is not None and verdict in block.passes
        return PatternOutcome(
            "ok",
            answer=draft,
            decision="pass" if passed else "fail",
            outputs={"draft": draft, "review": critique.answer or ""},
        )


review = Review()
#: The strategy this package provides, found by create_crew when the package is installed.
pattern = review

__all__ = ["Review", "pattern", "review", "verdict_of"]
