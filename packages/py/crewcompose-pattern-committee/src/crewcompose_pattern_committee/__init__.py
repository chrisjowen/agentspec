"""committee@1: voters discuss a question in rounds, then vote."""

from __future__ import annotations

import asyncio
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal

from crewcompose_adapter import (
    CapabilityRequirement,
    CrewContext,
    CrewMember,
    PatternCheck,
    PatternCheckContext,
    PatternOutcome,
    ResolvedCrew,
    UnsupportedIssue,
    block_of,
    parse_choice,
)


def _number(value: Any) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool)


@dataclass(slots=True)
class _Vote:
    method: Literal["majority", "plurality", "unanimous"]
    options: list[str]


@dataclass(slots=True)
class _CommitteeBlock:
    rounds: int
    visibility: Literal["open", "blind-until-reveal"]
    voters: list[str]
    tie_break: Literal["chair", "none"]
    parallel: bool
    chair: str | None = None
    vote: _Vote | None = None


def _committee_block(crew: ResolvedCrew) -> _CommitteeBlock:
    block = block_of(crew)
    chair = next((m.name for m in crew.members if m.role == "chair"), None)
    vote = block.get("vote")
    return _CommitteeBlock(
        rounds=block["rounds"] if _number(block.get("rounds")) else 1,
        visibility=block.get("visibility") or "open",
        voters=[str(v) for v in block["voters"]]
        if isinstance(block.get("voters"), list)
        else [m.name for m in crew.members if m.name != chair],
        tie_break=block.get("tie_break") or "none",
        parallel=block.get("parallel") is True,
        chair=chair,
        vote=_Vote(vote.get("method") or "majority", [str(o) for o in vote["options"]])
        if isinstance(vote, dict) and isinstance(vote.get("options"), list)
        else None,
    )


#: The first vote option named as a whole word in a reply, looking at its first line first.
parse_vote = parse_choice


@dataclass(frozen=True, slots=True)
class Tally:
    #: The options tied for the lead (or the winner alone).
    leading: list[str]
    winner: str | None = None


def tally(
    votes: Mapping[str, str | None], method: Literal["majority", "plurality", "unanimous"], options: Sequence[str]
) -> Tally:
    """Tally votes by method: the winning option, or the options tied for the lead when nothing wins."""
    cast = list(votes.values())
    counts = {o: sum(1 for v in cast if v == o) for o in options}
    top = max([0, *counts.values()])
    leading = [o for o in options if top > 0 and counts[o] == top]
    if method == "unanimous":
        won = len(cast) > 0 and len(leading) == 1 and top == len(cast)
    elif method == "majority":
        won = len(leading) == 1 and top > len(cast) / 2
    else:
        won = len(leading) == 1
    return Tally(leading, leading[0] if won else None)


@dataclass(frozen=True, slots=True)
class _Position:
    member: str
    round: int
    text: str


class Committee:
    """committee@1: every round the coordinator asks each voter for a position (in turn, or all
    at once with `parallel`), showing what the visibility rules allow. Then the voters vote,
    the method decides, and the chair breaks a tie when the crew says so."""

    id = "committee"
    major = 1

    def check(self, crew: ResolvedCrew, members: Sequence[CrewMember], adapters: PatternCheckContext) -> PatternCheck:
        block = _committee_block(crew)
        issues: list[UnsupportedIssue] = []
        chairs = [m for m in crew.members if m.role == "chair"]
        if len(chairs) > 1:
            issues.append(
                UnsupportedIssue(
                    "crew.committee",
                    "/members",
                    f"a committee has at most one member with role chair (found {', '.join(c.name for c in chairs)})",
                )
            )
        if block.tie_break == "chair" and not chairs:
            issues.append(
                UnsupportedIssue(
                    "crew.committee", "/committee/tie_break", "tie_break: chair needs a member with role chair"
                )
            )
        if crew.outcome.by == "vote" and block.vote is None:
            issues.append(UnsupportedIssue("crew.committee", "/outcome/by", "outcome by vote needs committee.vote"))
        if crew.limits.max_rounds is not None and block.rounds > crew.limits.max_rounds:
            issues.append(
                UnsupportedIssue(
                    "crew.limits",
                    "/committee/rounds",
                    f"{block.rounds} rounds exceed limits.max_rounds ({crew.limits.max_rounds})",
                )
            )
        requires = (
            [
                CapabilityRequirement(
                    "parallel_sessions",
                    block.voters,
                    "/committee/parallel",
                    "committee.parallel needs to ask the voters at the same time",
                )
            ]
            if block.parallel
            else []
        )
        return PatternCheck(requires, issues)

    async def run(self, context: CrewContext) -> PatternOutcome:
        block = _committee_block(context.crew)
        positions: list[_Position] = []

        def shown(member: str, round: int) -> list[_Position]:
            visibility = context.member(member).spec.overrides.visibility
            return [
                p
                for p in positions
                if visibility != "none"
                and not (visibility == "own" and p.member != member)
                and (p.round < round or (block.visibility == "open" and p.round == round))
            ]

        def listing(items: list[_Position]) -> str:
            if not items:
                return ""
            return "\n\nWhat the committee has said so far:\n" + "\n".join(
                f"- {p.member} (round {p.round}): {p.text}" for p in items
            )

        async def ask(member: str, round: int) -> None:
            content = f"{context.input}\n\nThis is round {round} of {block.rounds} of a committee discussion. Give your position on the question above in a few sentences.{listing(shown(member, round))}"
            reply = await context.send(from_="coordinator", to=member, content=content, round=round)
            if reply.status == "ok":
                positions.append(_Position(member, round, reply.text))

        for round in range(1, block.rounds + 1):
            if block.parallel:
                await asyncio.gather(*(ask(member, round) for member in block.voters))
            else:
                for member in block.voters:
                    await ask(member, round)
            end = await context.emit(
                "on_round_end", {"round": round, "positions": [p for p in positions if p.round == round]}
            )
            if end.verdict == "deny":
                break

        if block.vote is None:
            return PatternOutcome("ok", answer=positions[-1].text if positions else "")
        options, method = block.vote.options, block.vote.method
        before = await context.emit("before_vote", {"options": options, "method": method})
        if before.verdict == "deny":
            return PatternOutcome("no-decision")

        votes: dict[str, str | None] = {}

        async def cast(member: str) -> None:
            content = (
                f"{context.input}\n\nThe discussion is over. Vote on the question above with exactly one of: {', '.join(options)}. "
                f"Put your vote alone on the first line, then one sentence on why.{listing(shown(member, block.rounds + 1))}"
            )
            reply = await context.send(from_="coordinator", to=member, content=content, visibility="private")
            votes[member] = parse_vote(reply.text, options) if reply.status == "ok" else None

        if block.parallel:
            await asyncio.gather(*(cast(member) for member in block.voters))
        else:
            for member in block.voters:
                await cast(member)
        # Votes in voter order, however they arrived.
        ordered = {v: votes.get(v) for v in block.voters}

        result = tally(ordered, method, options)
        if result.winner:
            return PatternOutcome("ok", decision=result.winner, votes=ordered)
        if block.tie_break == "chair" and block.chair and result.leading:
            summary = "\n".join(f"- {m}: {v or 'abstained'}" for m, v in ordered.items())
            content = (
                f"{context.input}\n\nThe committee's vote decided nothing ({method}). As chair, decide: answer with exactly one of: "
                f"{', '.join(result.leading)} on the first line, then one sentence on why.\n\nVotes:\n{summary}{listing(positions)}"
            )
            reply = await context.send(from_="coordinator", to=block.chair, content=content, visibility="private")
            decision = parse_vote(reply.text, result.leading) if reply.status == "ok" else None
            if decision:
                return PatternOutcome("ok", decision=decision, votes=ordered)
        return PatternOutcome("no-decision", votes=ordered)


committee = Committee()
#: The strategy this package provides, found by create_crew when the package is installed.
pattern = committee

__all__ = ["Committee", "Tally", "committee", "parse_vote", "pattern", "tally"]
