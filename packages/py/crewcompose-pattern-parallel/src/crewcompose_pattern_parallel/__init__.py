"""parallel@1: fan out to members or nested patterns at once, keep each result under its own key, then gather."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Sequence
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
    unit_members,
    unit_of,
)


@dataclass(frozen=True, slots=True)
class _Branch:
    key: str
    run: Any
    task: str | None = None


@dataclass(frozen=True, slots=True)
class _ParallelBlock:
    branches: list[_Branch]
    member: str | None
    reducer: Literal["concat", "json"]


def _parallel_block(crew: ResolvedCrew) -> _ParallelBlock:
    block = block_of(crew)
    branches = [
        _Branch(str(b.get("key")), b.get("run"), b["task"] if isinstance(b.get("task"), str) else None)
        for b in (block.get("branches") if isinstance(block.get("branches"), list) else [])
    ]
    gather = block.get("gather") if isinstance(block.get("gather"), dict) else {}
    member = gather.get("member") if isinstance(gather.get("member"), str) else None
    return _ParallelBlock(branches, member, "json" if gather.get("reducer") == "json" else "concat")


def reduce(outputs: dict[str, str], reducer: Literal["concat", "json"]) -> str:
    """Gather the branches' results with a reducer: each under a heading with its key, or a JSON object of key to result."""
    if reducer == "json":
        return json.dumps(outputs, indent=2, ensure_ascii=False)
    return "\n\n".join(f"## {key}\n\n{text}" for key, text in outputs.items())


class Parallel:
    """parallel@1: every branch runs on the input at the same time (a member is sent it; a nested
    pattern runs on it in its own scope), each result is kept under the branch's key, and a member
    or a reducer gathers them."""

    id = "parallel"
    major = 1

    def check(self, crew: ResolvedCrew, members: Sequence[CrewMember], adapters: PatternCheckContext) -> PatternCheck:
        block = _parallel_block(crew)
        issues: list[UnsupportedIssue] = []
        keys: set[str] = set()
        asked: set[str] = set()
        for i, branch in enumerate(block.branches):
            if branch.key in keys:
                issues.append(
                    UnsupportedIssue(
                        "crew.parallel",
                        f"/parallel/branches/{i}/key",
                        f'two branches keep their result under "{branch.key}"; every branch needs its own key',
                    )
                )
            keys.add(branch.key)
            unit = unit_of(branch.run)
            if unit is not None and unit.member is not None:
                if unit.member in asked:
                    issues.append(
                        UnsupportedIssue(
                            "crew.parallel",
                            f"/parallel/branches/{i}/run",
                            f'member "{unit.member}" runs two branches; a member answers one message at a time',
                        )
                    )
                asked.add(unit.member)
        involved = list(dict.fromkeys(name for b in block.branches for name in unit_members(crew, b.run)))
        requires = [
            CapabilityRequirement(
                "parallel_sessions",
                involved,
                "/parallel/branches",
                "parallel@1 needs to run the branches at the same time",
            )
        ]
        return PatternCheck(requires, issues)

    async def run(self, context: CrewContext) -> PatternOutcome:
        block = _parallel_block(context.crew)
        results = await asyncio.gather(
            *(
                context.run_unit(b.run, f"{b.task}\n\n{context.input}" if b.task else context.input)
                for b in block.branches
            )
        )
        outputs = {branch.key: result.answer or "" for branch, result in zip(block.branches, results, strict=True)}
        if block.member is not None:
            listing = reduce(outputs, "concat")
            gathered = await context.run_unit(
                block.member,
                f"{context.input}\n\nThe results of the parallel branches, each under its key:\n\n{listing}\n\nGather them into one answer to the input above.",
                visibility="private",
            )
            answer = gathered.answer or ""
        else:
            answer = reduce(outputs, block.reducer)
        return PatternOutcome("ok", answer=answer, outputs=outputs)


parallel = Parallel()
#: The strategy this package provides, found by create_crew when the package is installed.
pattern = parallel

__all__ = ["Parallel", "parallel", "pattern", "reduce"]
