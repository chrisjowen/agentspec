"""A minimal in-memory harness: the smallest possible strategy, used to test the shared runtime."""

from __future__ import annotations

from dataclasses import dataclass, field, replace

from ..adapter import BoundTool, HarnessTurn, SessionPlan, ToolCallGate, ToolCallInfo
from ..capabilities import CAPABILITY_PARTS, Capability, assert_supported
from ..context import TranscriptItem
from ..crew.types import CrewCapabilities
from ..fallback import ModelCandidate, ModelError, Serves, check_fallback
from ..limits import LimitExceededError, ReportedUsage
from ..media import Part, file_parts, text_of
from ..runtime import denied_message
from .scripted import ScriptedModel, ScriptStep, step_parts

_native = Capability("native", "Handled by the reference loop or the core.")
_none = Capability("unsupported", "The reference harness has no MCP client.")
_input = Capability("native", "Shown to the scripted model as a file part.")
_output = Capability("native", "Returned from the script as a file part.")
_NOTES = {
    "model.fallback": Capability(
        "native", "Switches between the scenario's model families when a scripted call fails."
    ),
    "model.context": Capability("native", "Applied to the history before every scripted call."),
    "limits.steps": Capability("native", "Counted before every scripted call."),
    "limits.tokens": Capability("native", "Each scripted call reports its usage."),
}

_respond = Capability("emulated", "The core's `respond` tool, called in the loop.")
_own = {
    "memory": Capability("native", "Recall and remember tools and automatic recall, run by the core."),
    "knowledge": Capability("native", "Search tools and automatic recall, run by the core."),
    "sessions.resume": Capability("native", "Seeded with the stored turns: the model is given them as prior messages."),
}


def _capability(part: str) -> Capability:
    if part in _own:
        return _own[part]
    if part.startswith("mcp."):
        return _none
    if part.startswith("output."):
        return _respond
    if part.startswith("io.input."):
        return _input
    if part.startswith("io.output."):
        return _output
    return _NOTES.get(part, _native)


CAPABILITIES = {part: _capability(part) for part in CAPABILITY_PARTS}
CAPABILITIES["workspace.fs"] = Capability(
    "emulated", "The core's workspace guard checks every tool call's path arguments."
)
CAPABILITIES["workspace.network"] = Capability(
    "emulated", "The core's workspace guard checks every tool call's URL arguments."
)

#: The reference harness runs crew delegates as its own sub-agents, so the core's native path is tested too.
CREW: CrewCapabilities = {
    "native_subagents": True,
    "parallel_sessions": True,
    "structured_output": True,
    "streaming": False,
    "cost_reporting": True,
    "delegate_usage_reporting": True,
}


def serves_from(model: ScriptedModel) -> Serves:
    """Whether the scenario's model families (all, when it names none) can serve a fallback candidate."""

    def serves(candidate: ModelCandidate) -> bool:
        if model.families is None:
            return True
        family = model.families.get(candidate.family)
        if family is None:
            return False
        window = family.context_window if family.context_window is not None else float("inf")
        if candidate.min_context is not None and window < candidate.min_context:
            return False
        return not (candidate.tools and not family.tools)

    return serves


@dataclass(slots=True)
class _Conversation:
    """One session's state: its history (for the context policy), the tokens the last call reported and the turn's cost."""

    history: list[TranscriptItem] = field(default_factory=list)
    turn: int = 0
    tokens: int = 0
    cost_usd: float = 0.0


async def _call(model: ScriptedModel, plan: SessionPlan, convo: _Conversation, serves: Serves) -> ScriptStep:
    """One scripted model call, under the session's context policy, limits and fallback."""
    while True:
        current = plan.fallback.current
        family = model.families.get(current) if model.families is not None and current is not None else None
        window = family.context_window if family is not None else None
        try:
            if plan.context is not None:
                before = convo.history

                async def summarize(_items: list[TranscriptItem], _prefer: list[str] | None) -> str:
                    return (await _answer(model, plan, convo)).text or ""

                convo.history = await plan.context.apply(convo.history, convo.tokens, window, summarize)
                # What the next call sends is reported by that call; until then the history is under the threshold.
                if convo.history is not before:
                    convo.tokens = 0
            model.saw_context([item.text for item in convo.history])
            step = await _answer(model, plan, convo)
            if step.error is not None:
                raise ModelError(step.error)
            plan.fallback.succeeded()
            return step
        except ModelError as error:
            decision = await plan.fallback.failed(error, serves)
            if decision.action == "fail":
                raise decision.error or error from None
            # A switch to a larger window starts from what the new model would be sent.
            if decision.action == "switch" and error.error_class == "context_exceeded":
                convo.tokens = 0


async def _answer(model: ScriptedModel, plan: SessionPlan, convo: _Conversation) -> ScriptStep:
    """Count the step, take the next scripted answer and report its usage."""
    await plan.limits.step()
    step = model.next()
    if step.usage is not None:
        plan.limits.usage(ReportedUsage(step.usage.input, step.usage.output, step.usage.cost_usd))
        if step.usage.input is not None:
            convo.tokens = step.usage.input
        convo.cost_usd += step.usage.cost_usd or 0
    return step


async def _loop(
    model: ScriptedModel,
    plan: SessionPlan,
    tools: list[BoundTool],
    gate: ToolCallGate,
    convo: _Conversation,
    serves: Serves,
    input: list[Part] | None = None,
) -> HarnessTurn:
    """Run the model/tool loop over a set of tools until the model answers. A call naming a native
    sub-agent runs that sub-agent's own loop, its delegation reported to the crew."""
    for file in file_parts(input or []):
        model.saw_media(file.media_type)
    for _ in range(25):
        step = await _call(model, plan, convo, serves)
        if not step.tool_calls:
            parts = step_parts(step)
            return HarnessTurn(text_of(parts), parts=parts) if step.parts is not None else HarnessTurn(step.text or "")
        for call in step.tool_calls:
            sub = next((s for s in plan.subagents if s.name == call.name), None)
            tool = next((t for t in tools if t.name == call.name and (call.mcp is None or t.mcp == call.mcp)), None)
            info = ToolCallInfo(
                call.name, call.name, call.args, tool.mcp if tool is not None and tool.mcp is not None else call.mcp
            )
            if sub is None and tool is None:
                model.saw_tool_result(f"unknown tool {call.name}")
                continue
            before = await gate.before(info)
            if not before.allowed:
                model.saw_tool_result(denied_message("before_tool_call", before.reason))
                continue
            parts: list[Part] = []
            if sub is not None:
                task = str(call.args.get("prompt", ""))
                delegation = await sub.delegation.before(task)
                if not delegation.allowed:
                    result, is_error = delegation.reason or "denied", True
                else:
                    model.saw_system_prompt(sub.plan.prompt)
                    sub_convo = _Conversation()
                    try:
                        answer = (
                            await _loop(model, sub.plan, sub.plan.tools, sub.plan.gate, sub_convo, serves_from(model))
                        ).text
                    except LimitExceededError as error:
                        # A limit ends the delegate's turn, not the lead's: the lead is told why.
                        result, is_error = f"[{sub.name}: {error}]", True
                    else:
                        replied = await sub.delegation.after(task, answer)
                        result, is_error = replied.text, not replied.allowed
                    finally:
                        # The lead's own turn cost includes what its native delegates spent (§7.5).
                        convo.cost_usd += sub_convo.cost_usd
            else:
                assert tool is not None
                try:
                    parts = await tool.invoke_parts(call.args)
                    result, is_error = text_of(parts), False
                except Exception as error:
                    result, is_error = f"error: {error}", True
            after = await gate.after(info, result, is_error, parts)
            seen = result if after.allowed else denied_message("after_tool_call", after.reason)
            model.saw_tool_result(seen)
            if after.allowed:
                for file in file_parts(parts):
                    model.saw_media(file.media_type)
            convo.history.append(TranscriptItem("tool", seen, convo.turn, call.name))
    raise RuntimeError("too many model steps")


class ReferenceSession:
    def __init__(self, model: ScriptedModel, plan: SessionPlan, serves: Serves) -> None:
        self.model = model
        self.plan = plan
        self._serves = serves
        self._convo = _Conversation()

    async def send(self, text: str) -> str | HarnessTurn:
        turn = await self._turn(text)
        return turn if turn.parts is not None or turn.cost_usd is not None else turn.text

    async def send_parts(self, parts: list[Part]) -> HarnessTurn:
        return await self._turn(text_of(parts), parts)

    async def _turn(self, text: str, parts: list[Part] | None = None) -> HarnessTurn:
        convo = self._convo
        convo.turn += 1
        convo.cost_usd = 0.0
        convo.history.append(TranscriptItem("user", text, convo.turn))
        answer = await _loop(self.model, self.plan, self.plan.tools, self.plan.gate, convo, self._serves, parts)
        convo.history.append(TranscriptItem("assistant", answer.text, convo.turn))
        # No cost unless the turn reported one, as a harness without cost reporting answers.
        return replace(answer, cost_usd=convo.cost_usd) if convo.cost_usd > 0 else answer

    async def close(self) -> None:
        pass


class ReferenceAdapter:
    id = "reference"
    capabilities = CAPABILITIES
    crew = CREW

    def __init__(self, model: ScriptedModel) -> None:
        self.model = model
        self._serves = serves_from(model)

    def prepare(self, agent) -> None:
        assert_supported(self.id, agent, self.capabilities)
        check_fallback(self.id, agent.model, len(agent.tools) > 0, self._serves)

    async def create_session(self, plan: SessionPlan) -> ReferenceSession:
        self.model.saw_system_prompt(plan.prompt)
        for skill in plan.skills:
            self.model.saw_skill(skill.name)
        prefer = plan.model.prefer if plan.model is not None else []
        first = next((family for family in prefer if self._serves(ModelCandidate(family, False))), None)
        if first is not None:
            plan.fallback.current = first
        session = ReferenceSession(self.model, plan, self._serves)
        # Native resume: the stored turns become the model's prior messages, and the history the context policy sees.
        convo = session._convo
        for turn in plan.history:
            self.model.saw_history(turn.input, turn.output)
            convo.turn += 1
            convo.history.extend(
                [TranscriptItem("user", turn.input, convo.turn), TranscriptItem("assistant", turn.output, convo.turn)]
            )
        return session
