"""Run one attempt of an agent/v1 case: one session, the case's turns in order (EVALS_SPEC.md §4)."""

from __future__ import annotations

import json
import re
from dataclasses import replace
from typing import Any

from crewcompose._jsregex import js_trim

from ..adapter import HarnessAdapter, ToolImplementation
from ..handlers import HandlerRegistry
from ..runtime import SecretResolver, TurnResult, create_agent
from ..types import FunctionToolSpec, ModelPreferences, ResolvedAgent
from .doubles import HumanScript, is_live, tool_double
from .record import Recorder
from .types import AttemptOutcome, EvalCase, EvalHost, Fixtures, zero_usage

_FENCED = re.compile(r"```(?:json)?\s*\n(.*?)\n```\s*", re.DOTALL)


def eval_definition(agent: ResolvedAgent, c: EvalCase) -> ResolvedAgent:
    """The agent with the case's model preferences (EVALS_SPEC.md §5), and with doubled MCP servers'
    tools bound as functions instead of the servers."""
    doubled: dict[str, Any] = c.fixtures.get("mcp") or {}
    mcp_tools = [
        FunctionToolSpec(
            name, f"{name} (MCP server {server}, doubled)", {"type": "object"}, f"/mcp/{server}", mcp=server
        )
        for server, tools in doubled.items()
        for name in tools
    ]
    model = agent.model
    if c.model is not None:
        prefer = c.model.get("prefer")
        reasoning = c.model.get("reasoning")
        model = ModelPreferences(
            prefer=list(prefer) if prefer is not None else (agent.model.prefer if agent.model else []),
            reasoning=reasoning if reasoning is not None else (agent.model.reasoning if agent.model else None),
            min_context=agent.model.min_context if agent.model else None,
        )
    return replace(
        agent, model=model, mcp=[s for s in agent.mcp if s.name not in doubled], tools=[*agent.tools, *mcp_tools]
    )


def tool_doubles(
    agent: ResolvedAgent, fixtures: Fixtures, doubles: dict[str, ToolImplementation] | None = None
) -> dict[str, ToolImplementation]:
    """A double for every tool the agent (and its live sub-agents) can call, unless the case opts in to
    the real one with `live: true`. A tool with no double fails when called: an eval never reaches a
    real tool by default."""
    doubles = {} if doubles is None else doubles
    for tool in agent.tools:
        if tool.kind == "function" and tool.mcp is not None:
            double = ((fixtures.get("mcp") or {}).get(tool.mcp) or {}).get(tool.name)
        else:
            double = (fixtures.get("tools") or {}).get(tool.name)
        if is_live(double):
            if tool.kind == "agent":
                tool_doubles(tool.agent, fixtures, doubles)
            continue
        doubles.setdefault(tool.name, tool_double(tool.name, double))
    return doubles


def output_of(text: str | None) -> Any:
    """The final response as a typed output: the text parsed as JSON (a fenced ```json block too), when it parses."""
    if text is None:
        return None
    trimmed = js_trim(text)
    fenced = _FENCED.fullmatch(trimmed)
    try:
        return json.loads(fenced.group(1) if fenced else trimmed)
    except ValueError:
        return None


def is_limit_error(error: BaseException | None) -> bool:
    """Whether a run stopped because a limit was reached (crew/v1 `CrewLimitError`, and any other `…LimitError`)."""
    return error is not None and type(error).__name__.endswith("LimitError")


def error_text(error: BaseException) -> str:
    return f"{type(error).__name__}: {error}"


def case_secrets(c: EvalCase, host: EvalHost) -> SecretResolver:
    """Fake secrets from the case's fixtures, then the host's."""
    fakes = c.fixtures.get("secrets") or {}

    def resolve(name: str) -> str | None:
        if name in fakes:
            return str(fakes[name])
        return host.secrets(name) if host.secrets is not None else None

    return resolve


async def run_agent_attempt(
    agent: ResolvedAgent, c: EvalCase, host: EvalHost, handlers: HandlerRegistry, adapter: HarnessAdapter
) -> AttemptOutcome:
    """Run one attempt of an agent case: one session, the case's turns in order."""
    definition = eval_definition(agent, c)
    recorder = Recorder()
    human = HumanScript(c.fixtures.get("human"))
    usage = zero_usage()
    turns: list[dict[str, Any]] = []
    last: TurnResult | None = None
    used: str | None = None

    def outcome(status: str, text: str | None = None, error: BaseException | None = None) -> AttemptOutcome:
        message = error_text(error) if error is not None else None
        model: dict[str, Any] = {}
        if definition.model is not None:
            model["requested"] = list(definition.model.prefer)
        if used is not None:
            model["used"] = used
        output = output_of(text)
        result: dict[str, Any] = {"status": status}
        if text is not None:
            result["text"] = text
        if output is not None:
            result["output"] = output
        result.update(turns=turns, tool_calls=recorder.tool_calls, usage=usage, model=model)
        if message is not None:
            result["error"] = message
        return AttemptOutcome(
            result, recorder.transcript, recorder.tool_calls, usage, len(turns), model, is_limit_error(error), message
        )

    try:
        bound = await create_agent(
            definition,
            adapter,
            handlers=handlers,
            tools=host.tools,
            doubles=tool_doubles(definition, c.fixtures),
            approve=human.approve,
            secrets=case_secrets(c, host),
            extensions=host.extensions,
            ignore_extensions=host.ignore_extensions,
            observe=recorder.observe,
            remote=host.remote,
        )
        session = await bound.start_session(c.params)
        try:
            for input in c.input if isinstance(c.input, list) else [c.input]:
                recorder.turn(input)
                last = await session.turn(input if isinstance(input, str) else str(input))
                if last.status == "ok":
                    usage["cost_usd"] += last.cost_usd or 0
                    if last.usage is not None:
                        usage["input_tokens"] += last.usage.input_tokens or 0
                        usage["output_tokens"] += last.usage.output_tokens or 0
                        used = last.usage.model if last.usage.model is not None else used
                said = {"text": last.text} if last.status == "ok" else {"reason": last.reason}
                turns.append({"input": input, "status": last.status, **said})
                recorder.response({"status": last.status, **said})
                if last.ended:
                    break
        finally:
            await session.close()
    except Exception as error:
        recorder.note("error", {"message": str(error)})
        return outcome("error", error=error)
    return outcome(
        last.status if last is not None else "ok", last.text if last is not None and last.status == "ok" else None
    )
