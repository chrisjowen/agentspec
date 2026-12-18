"""hierarchy@1: hierarchical task decomposition, by recursive delegation down a tree of managers."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass

from crewcompose_adapter import (
    CrewContext,
    CrewMember,
    PatternCheck,
    PatternCheckContext,
    PatternOutcome,
    ResolvedCrew,
    UnsupportedIssue,
    block_of,
    message_refused,
)


@dataclass(frozen=True, slots=True)
class _HierarchyBlock:
    root: str
    #: Each manager's reports, in declaration order.
    managers: dict[str, list[str]]
    max_depth: int
    max_delegations: int | None


def _hierarchy_block(crew: ResolvedCrew) -> _HierarchyBlock:
    block = block_of(crew)
    managers: dict[str, list[str]] = {}
    for entry in block.get("managers") if isinstance(block.get("managers"), list) else []:
        managers[str(entry.get("member"))] = [str(r) for r in entry.get("reports") or []]
    max_depth = block.get("max_depth")
    max_delegations = block.get("max_delegations")
    return _HierarchyBlock(
        str(block.get("root")),
        managers,
        max_depth if isinstance(max_depth, int) else 3,
        max_delegations if isinstance(max_delegations, int) else None,
    )


def tree_depth(root: str, managers: Mapping[str, Sequence[str]]) -> int | str:
    """The levels of delegation below the root (0 when the root has no reports), or a problem:
    a member with two managers, a cycle, or a manager the root cannot reach."""
    manager: dict[str, str] = {}
    for boss, reports in managers.items():
        for report in reports:
            if report in manager:
                return f'"{report}" reports to both "{manager[report]}" and "{boss}"'
            manager[report] = boss
    if root in manager:
        return f'the root "{root}" reports to "{manager[root]}"'
    depth = 0
    seen = {root}
    level = [root]
    while level:
        nxt = [r for m in level for r in managers.get(m, [])]
        for member in nxt:
            if member in seen:
                return f'"{member}" is its own manager, through the tree'
            seen.add(member)
        if nxt:
            depth += 1
        level = nxt
    unreachable = next((m for m in managers if m not in seen), None)
    if unreachable is not None:
        return f'the manager "{unreachable}" is not under the root "{root}"'
    return depth


class Hierarchy:
    """hierarchy@1: every manager is given one delegate tool per report (the coordinated path, so
    every delegation is a guarded, recorded message); the user's input goes to the root, whose
    answer is the outcome."""

    id = "hierarchy"
    major = 1

    def check(self, crew: ResolvedCrew, members: Sequence[CrewMember], adapters: PatternCheckContext) -> PatternCheck:
        block = _hierarchy_block(crew)
        issues: list[UnsupportedIssue] = []
        if block.root not in block.managers:
            issues.append(
                UnsupportedIssue(
                    "crew.hierarchy", "/hierarchy/root", f'the root "{block.root}" must be one of the managers'
                )
            )
        for name in block.managers:
            member = next((m for m in members if m.name == name), None)
            if member is not None and member.kind == "remote":
                issues.append(
                    UnsupportedIssue(
                        "crew.hierarchy",
                        "/hierarchy/managers",
                        f'the manager "{name}" must be a local member: it is given the delegate tools',
                    )
                )
        tree = tree_depth(block.root, block.managers)
        if isinstance(tree, str):
            issues.append(UnsupportedIssue("crew.hierarchy", "/hierarchy/managers", tree))
        elif tree > block.max_depth:
            issues.append(
                UnsupportedIssue(
                    "crew.hierarchy",
                    "/hierarchy/max_depth",
                    f"the tree is {tree} levels deep, more than max_depth ({block.max_depth})",
                )
            )
        return PatternCheck([], issues)

    async def run(self, context: CrewContext) -> PatternOutcome:
        block = _hierarchy_block(context.crew)
        delegations = 0

        def budget() -> str | None:
            nonlocal delegations
            if block.max_delegations is not None and delegations >= block.max_delegations:
                return f"the hierarchy's delegation limit ({block.max_delegations}) is reached"
            delegations += 1
            return None

        # Every manager's session starts with its delegate tools before any message is sent.
        for manager, reports in block.managers.items():
            await context.start(manager, tools=[context.delegate_tool(manager, report, budget) for report in reports])
        reply = await context.send(from_="user", to=block.root, content=context.input)
        return PatternOutcome("ok", answer=reply.text if reply.status == "ok" else message_refused(block.root, reply))


hierarchy = Hierarchy()
#: The strategy this package provides, found by create_crew when the package is installed.
pattern = hierarchy

__all__ = ["Hierarchy", "hierarchy", "pattern", "tree_depth"]
