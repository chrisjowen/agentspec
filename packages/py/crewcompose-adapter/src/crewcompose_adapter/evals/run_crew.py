"""Run one attempt of a crew/v1 case: one run of the crew with the case's input (EVALS_SPEC.md §4)."""

from __future__ import annotations

import json
from dataclasses import replace
from typing import Any

from ..adapter import HarnessAdapter, ToolImplementation
from ..crew.runtime import Crew, create_crew
from ..crew.types import CrewResult, LocalMemberSpec, MemberSpec, ResolvedCrew
from ..handlers import HandlerRegistry
from ..types import ResolvedAgent
from .doubles import HumanScript, is_live, member_double_adapter
from .record import Recorder
from .run_agent import case_secrets, error_text, eval_definition, is_limit_error, output_of, tool_doubles
from .types import AttemptOutcome, EvalCase, EvalHost, zero_usage


def _stub_agent(name: str) -> ResolvedAgent:
    """A stand-in agent for a crew member answered by a double: it has nothing a harness must carry."""
    return ResolvedAgent(
        name=name,
        prompt=f"(eval double for {name})",
        params={},
        tools=[],
        mcp=[],
        skills=[],
        hooks={},
        guards={},
        extensions=[],
        events=[],
    )


def eval_members(members: list[MemberSpec], c: EvalCase, adapters: dict[str, HarnessAdapter]) -> list[MemberSpec]:
    """Members with the case's model preferences, doubled members replaced by stand-ins answered by their doubles."""
    doubles = c.fixtures.get("members") or {}
    result: list[MemberSpec] = []
    for member in members:
        double = doubles.get(member.name)
        if double is not None and not is_live(double):
            adapters[member.name] = member_double_adapter(member.name, double)
            stub = _stub_agent(member.name)
            if member.kind == "local":
                result.append(replace(member, agent=stub))
            else:
                result.append(
                    LocalMemberSpec(
                        member.name, member.description, member.overrides, "eval-double", stub, {}, member.role
                    )
                )
        elif member.kind == "local":
            result.append(replace(member, agent=eval_definition(member.agent, c)))
        else:
            result.append(member)
    return result


def _member_tool_doubles(agents: list[ResolvedAgent], c: EvalCase) -> dict[str, ToolImplementation]:
    """Doubles for every local member's tools."""
    doubles: dict[str, ToolImplementation] = {}
    for agent in agents:
        tool_doubles(agent, c.fixtures, doubles)
    return doubles


def _crew_input(value: Any) -> str:
    return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, separators=(",", ":"))


async def run_crew_attempt(
    crew: ResolvedCrew, c: EvalCase, host: EvalHost, handlers: HandlerRegistry, adapter: HarnessAdapter
) -> AttemptOutcome:
    """Run one attempt of a crew/v1 case: one run with the case's input."""
    recorder = Recorder()
    human = HumanScript(c.fixtures.get("human"))
    adapters: dict[str, HarnessAdapter] = {}
    members = eval_members(crew.members, c, adapters)
    local = [m.agent for m in members if m.kind == "local"]
    recorder.turn(c.input)
    run: CrewResult | None = None
    failure: Exception | None = None
    bound: Crew | None = None
    try:
        bound = await create_crew(
            replace(crew, members=members),
            adapter,
            adapters=adapters,
            handlers=handlers,
            tools=host.tools,
            doubles=_member_tool_doubles(local, c),
            approve=human.approve,
            human=human.channel,
            secrets=case_secrets(c, host),
            extensions=host.extensions,
            ignore_extensions=host.ignore_extensions,
            observe=recorder.observe,
            patterns=host.patterns,
            remote=host.remote,
        )
        run = await bound.run(_crew_input(c.input))
        recorder.response(
            {"status": run.status, "text": run.text, **({"decision": run.decision} if run.decision is not None else {})}
        )
    except Exception as error:
        failure = error
        recorder.note("error", {"message": str(error)})
    finally:
        if bound is not None:
            await bound.close()

    result: dict[str, Any] = {"status": run.status if run is not None else "error"}
    if run is not None:
        result["text"] = run.text
        output = output_of(run.text)
        if output is not None:
            result["output"] = output
        for key in ("decision", "votes", "outputs"):
            if getattr(run, key) is not None:
                result[key] = getattr(run, key)
    transcript = run.transcript if run is not None else []
    result["rounds"] = max([0, *(m.round or 0 for m in transcript)])
    result["messages"] = [
        {"from": m.from_, "to": m.to, "content": m.content, **({"round": m.round} if m.round is not None else {})}
        for m in transcript
    ]
    result["denied_messages"] = recorder.denied_messages
    usage = {**zero_usage(), "cost_usd": run.cost_usd if run is not None else 0}
    message = error_text(failure) if failure is not None else None
    result.update(tool_calls=recorder.tool_calls, usage=usage)
    if message is not None:
        result["error"] = message
    return AttemptOutcome(
        result, recorder.transcript, recorder.tool_calls, usage, 1, {}, is_limit_error(failure), message
    )
