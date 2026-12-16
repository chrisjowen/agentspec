"""Interaction patterns: the PatternRunner strategy, its registry, and the standard orchestrator@1 and committee@1."""

from __future__ import annotations

import asyncio
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal, Protocol

from agentspec import CrewCapability

from ..adapter import BoundTool, HarnessAdapter, SubAgentPlan
from ..errors import UnsupportedIssue
from .types import ResolvedCrew

if TYPE_CHECKING:
    from .runtime import CrewContext, CrewMember


@dataclass(slots=True)
class PatternOutcome:
    """What a pattern's run produced, before the crew's `outcome` turns it into the result."""

    status: Literal["ok", "no-decision"]
    #: The lead's answer (orchestrator) or the last word.
    answer: str | None = None
    #: The winning option (committee).
    decision: str | None = None
    votes: dict[str, str | None] | None = None


@dataclass(frozen=True, slots=True)
class CapabilityRequirement:
    """A capability some members need, given how the crew configured the pattern."""

    capability: CrewCapability
    members: list[str]
    pointer: str
    #: Finishes the sentence "member X lacks <capability>, which ...".
    why: str


@dataclass(slots=True)
class PatternCheck:
    requires: list[CapabilityRequirement] = field(default_factory=list)
    issues: list[UnsupportedIssue] = field(default_factory=list)


class PatternRunner(Protocol):
    """The strategy for one interaction pattern.

    A pattern ships a pattern/v1 manifest (the schema of its block, the capabilities it
    requires) in a registry; the host registers a runner for its id and major version. Runners
    use only the crew context: member sessions, envelopes and crew events, never a harness directly.
    """

    #: The pattern id, as in its manifest.
    id: str
    #: The major version this runner implements.
    major: int

    def check(self, crew: ResolvedCrew, members: Sequence[CrewMember], adapters: Mapping[str, HarnessAdapter]) -> PatternCheck:
        """Load-time checks: capabilities the block calls for, and anything else that would fail later."""
        ...

    async def run(self, context: CrewContext) -> PatternOutcome: ...


class PatternRegistry:
    """The pattern runners a host provides, by id and major version."""

    def __init__(self) -> None:
        self._runners: dict[str, PatternRunner] = {}

    def register(self, runner: PatternRunner) -> PatternRegistry:
        self._runners[f"{runner.id}@{runner.major}"] = runner
        return self

    def get(self, id: str, major: int) -> PatternRunner | None:
        return self._runners.get(f"{id}@{major}")


def _block_of(crew: ResolvedCrew) -> dict[str, Any]:
    return crew.block if isinstance(crew.block, dict) else {}


def _number(value: Any) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool)


# ---------------------------------------------------------------- orchestrator@1


@dataclass(slots=True)
class _OrchestratorBlock:
    lead: str
    delegates: list[str]
    mode: Literal["auto", "native", "coordinated"]
    max_delegations: int | None = None


def _orchestrator_block(crew: ResolvedCrew) -> _OrchestratorBlock:
    block = _block_of(crew)
    lead = str(block.get("lead"))
    delegates = [str(d) for d in block["delegates"]] if isinstance(block.get("delegates"), list) else [m.name for m in crew.members if m.name != lead]
    return _OrchestratorBlock(
        lead=lead,
        delegates=delegates,
        mode=block.get("mode") or "auto",
        max_delegations=block["max_delegations"] if _number(block.get("max_delegations")) else None,
    )


def native_blocker(crew: ResolvedCrew, lead: str, delegate: str, adapters: Mapping[str, HarnessAdapter]) -> str | None:
    """Why a local delegate cannot be a native sub-agent of the lead, or None when it can."""
    lead_adapter = adapters.get(lead)
    adapter = adapters.get(delegate)
    spec = next((m for m in crew.members if m.name == delegate), None)
    if lead_adapter is None or adapter is None or spec is None or spec.kind != "local":
        return "it is a remote member"
    if not getattr(lead_adapter, "crew", {}).get("native_subagents", False):
        return f"the lead's harness ({lead_adapter.id}) has no native sub-agents"
    if adapter is not lead_adapter:
        return f"it runs on a different harness ({adapter.id}) from the lead ({lead_adapter.id})"
    if spec.agent.mcp:
        return "it uses MCP servers, which native sub-agents do not carry"
    if spec.agent.skills:
        return "it uses skills, which native sub-agents do not carry"
    return None


class Orchestrator:
    """orchestrator@1: the lead plans and delegates.

    Local delegates the lead's harness can run natively become its sub-agents (mode auto or
    native); every other delegate, remote ones included, is a tool that sends a message
    through the coordinator.
    """

    id = "orchestrator"
    major = 1

    def check(self, crew: ResolvedCrew, members: Sequence[CrewMember], adapters: Mapping[str, HarnessAdapter]) -> PatternCheck:
        block = _orchestrator_block(crew)
        issues: list[UnsupportedIssue] = []
        lead = next((m for m in members if m.name == block.lead), None)
        if lead is not None and lead.kind == "remote":
            issues.append(UnsupportedIssue("crew.orchestrator", "/orchestrator/lead", f'the lead "{block.lead}" must be a local member: it is given the delegate tools'))
        if block.lead in block.delegates:
            issues.append(UnsupportedIssue("crew.orchestrator", "/orchestrator/delegates", "the lead cannot delegate to itself"))
        if block.mode == "native":
            for name in block.delegates:
                member = next((m for m in members if m.name == name), None)
                if member is None or member.kind != "local":
                    continue
                blocker = native_blocker(crew, block.lead, name, adapters)
                if blocker:
                    issues.append(UnsupportedIssue("crew.native_subagents", "/orchestrator/mode", f'mode native, but delegate "{name}" cannot be a native sub-agent: {blocker}'))
        return PatternCheck([], issues)

    async def run(self, context: CrewContext) -> PatternOutcome:
        block = _orchestrator_block(context.crew)
        adapters = {m.name: adapter for m in context.members if (adapter := context.harness(m.name)) is not None}
        delegations = 0

        def budget() -> str | None:
            nonlocal delegations
            if block.max_delegations is not None and delegations >= block.max_delegations:
                return f"the lead's delegation limit ({block.max_delegations}) is reached"
            delegations += 1
            return None

        tools: list[BoundTool] = []
        subagents: list[SubAgentPlan] = []
        for name in block.delegates:
            native = block.mode != "coordinated" and native_blocker(context.crew, block.lead, name, adapters) is None
            if native:
                subagents.append(context.native_subagent(block.lead, name, budget))
            else:
                tools.append(context.delegate_tool(block.lead, name, budget))
        await context.start(block.lead, tools=tools, subagents=subagents)
        reply = await context.send(from_="user", to=block.lead, content=context.input)
        return PatternOutcome("ok", answer=reply.text if reply.status == "ok" else f"[{block.lead}: {reply.reason}]")


# ---------------------------------------------------------------- committee@1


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
    block = _block_of(crew)
    chair = next((m.name for m in crew.members if m.role == "chair"), None)
    vote = block.get("vote")
    return _CommitteeBlock(
        rounds=block["rounds"] if _number(block.get("rounds")) else 1,
        visibility=block.get("visibility") or "open",
        voters=[str(v) for v in block["voters"]] if isinstance(block.get("voters"), list) else [m.name for m in crew.members if m.name != chair],
        tie_break=block.get("tie_break") or "none",
        parallel=block.get("parallel") is True,
        chair=chair,
        vote=_Vote(vote.get("method") or "majority", [str(o) for o in vote["options"]]) if isinstance(vote, dict) and isinstance(vote.get("options"), list) else None,
    )


def parse_vote(text: str, options: Sequence[str]) -> str | None:
    """The first vote option named as a whole word in a reply, looking at its first line first."""

    def find(line: str) -> str | None:
        best: tuple[str, int] | None = None
        for option in options:
            match = re.search(rf"(?:^|[^a-z0-9_-]){re.escape(option)}(?:$|[^a-z0-9_-])", line, re.IGNORECASE)
            if match and (best is None or match.start() < best[1]):
                best = (option, match.start())
        return best[0] if best else None

    return find(text.split("\n")[0]) or find(text)


@dataclass(frozen=True, slots=True)
class Tally:
    #: The options tied for the lead (or the winner alone).
    leading: list[str]
    winner: str | None = None


def tally(votes: Mapping[str, str | None], method: Literal["majority", "plurality", "unanimous"], options: Sequence[str]) -> Tally:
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

    def check(self, crew: ResolvedCrew, members: Sequence[CrewMember], adapters: Mapping[str, HarnessAdapter]) -> PatternCheck:
        block = _committee_block(crew)
        issues: list[UnsupportedIssue] = []
        chairs = [m for m in crew.members if m.role == "chair"]
        if len(chairs) > 1:
            issues.append(UnsupportedIssue("crew.committee", "/members", f"a committee has at most one member with role chair (found {', '.join(c.name for c in chairs)})"))
        if block.tie_break == "chair" and not chairs:
            issues.append(UnsupportedIssue("crew.committee", "/committee/tie_break", "tie_break: chair needs a member with role chair"))
        if crew.outcome.by == "vote" and block.vote is None:
            issues.append(UnsupportedIssue("crew.committee", "/outcome/by", "outcome by vote needs committee.vote"))
        if crew.limits.max_rounds is not None and block.rounds > crew.limits.max_rounds:
            issues.append(UnsupportedIssue("crew.limits", "/committee/rounds", f"{block.rounds} rounds exceed limits.max_rounds ({crew.limits.max_rounds})"))
        requires = (
            [CapabilityRequirement("parallel_sessions", block.voters, "/committee/parallel", "committee.parallel needs to ask the voters at the same time")]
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
            return "\n\nWhat the committee has said so far:\n" + "\n".join(f"- {p.member} (round {p.round}): {p.text}" for p in items)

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
            end = await context.emit("on_round_end", {"round": round, "positions": [p for p in positions if p.round == round]})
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


#: The standard runners.
orchestrator = Orchestrator()
committee = Committee()


def standard_patterns() -> PatternRegistry:
    """The standard patterns: orchestrator@1 and committee@1."""
    return PatternRegistry().register(orchestrator).register(committee)
