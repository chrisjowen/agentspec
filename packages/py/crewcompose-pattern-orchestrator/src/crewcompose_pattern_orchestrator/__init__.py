"""orchestrator@1: a lead plans the work and delegates tasks to the other members."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal

from crewcompose_adapter import (
    BoundTool,
    CrewContext,
    CrewMember,
    HarnessAdapter,
    PatternCheck,
    PatternCheckContext,
    PatternOutcome,
    ResolvedCrew,
    SubAgentPlan,
    UnsupportedIssue,
    block_of,
)


def _number(value: Any) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool)


@dataclass(slots=True)
class _OrchestratorBlock:
    lead: str
    delegates: list[str]
    mode: Literal["auto", "native", "coordinated"]
    max_delegations: int | None = None


def _orchestrator_block(crew: ResolvedCrew) -> _OrchestratorBlock:
    block = block_of(crew)
    lead = str(block.get("lead"))
    delegates = (
        [str(d) for d in block["delegates"]]
        if isinstance(block.get("delegates"), list)
        else [m.name for m in crew.members if m.name != lead]
    )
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
    if any(m.read == "auto" or m.write == "auto" for m in spec.agent.memory):
        return (
            "it has a memory source with read: auto or write: auto, which a native sub-agent cannot recall or extract"
        )
    if any(k.search == "auto" for k in spec.agent.knowledge):
        return "it has a knowledge source with search: auto, which a native sub-agent cannot recall"
    own_limits = spec.agent.limits is not None or bool(spec.overrides.limits)
    if own_limits and not getattr(lead_adapter, "crew", {}).get("delegate_usage_reporting", False):
        return (
            f"it has its own limits, and the lead's harness ({lead_adapter.id}) cannot report a native "
            "sub-agent's own usage separately (delegate_usage_reporting); use orchestrator.mode: coordinated"
        )
    return None


class Orchestrator:
    """orchestrator@1: the lead plans and delegates.

    Local delegates the lead's harness can run natively become its sub-agents (mode auto or
    native); every other delegate, remote ones included, is a tool that sends a message
    through the coordinator.
    """

    id = "orchestrator"
    major = 1

    def check(self, crew: ResolvedCrew, members: Sequence[CrewMember], adapters: PatternCheckContext) -> PatternCheck:
        block = _orchestrator_block(crew)
        issues: list[UnsupportedIssue] = []
        lead = next((m for m in members if m.name == block.lead), None)
        if lead is not None and lead.kind == "remote":
            issues.append(
                UnsupportedIssue(
                    "crew.orchestrator",
                    "/orchestrator/lead",
                    f'the lead "{block.lead}" must be a local member: it is given the delegate tools',
                )
            )
        if block.lead in block.delegates:
            issues.append(
                UnsupportedIssue("crew.orchestrator", "/orchestrator/delegates", "the lead cannot delegate to itself")
            )
        if block.mode == "native":
            for name in block.delegates:
                member = next((m for m in members if m.name == name), None)
                if member is None or member.kind != "local":
                    continue
                blocker = native_blocker(crew, block.lead, name, adapters)
                if blocker:
                    issues.append(
                        UnsupportedIssue(
                            "crew.native_subagents",
                            "/orchestrator/mode",
                            f'mode native, but delegate "{name}" cannot be a native sub-agent: {blocker}',
                        )
                    )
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


orchestrator = Orchestrator()
#: The strategy this package provides, found by create_crew when the package is installed.
pattern = orchestrator

__all__ = ["Orchestrator", "native_blocker", "orchestrator", "pattern"]
