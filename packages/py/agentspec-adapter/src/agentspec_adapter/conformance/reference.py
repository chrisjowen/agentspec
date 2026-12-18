"""A minimal in-memory harness: the smallest possible strategy, used to test the shared runtime."""

from __future__ import annotations

from ..adapter import BoundTool, SessionPlan, ToolCallGate, ToolCallInfo
from ..capabilities import CAPABILITY_PARTS, Capability, assert_supported
from ..crew.types import CrewCapabilities
from ..runtime import denied_message
from .scripted import ScriptedModel

_native = Capability("native", "Handled by the reference loop or the core.")
_none = Capability("unsupported", "The reference harness has no MCP client.")
_respond = Capability("emulated", "The core's `respond` tool, called in the loop.")

CAPABILITIES = {
    **{part: (_none if part.startswith("mcp.") else _respond if part.startswith("output.") else _native) for part in CAPABILITY_PARTS},
    "memory": Capability("native", "Recall and remember tools and automatic recall, run by the core."),
    "knowledge": Capability("native", "Search tools and automatic recall, run by the core."),
    "sessions.resume": Capability("native", "Seeded with the stored turns: the model is given them as prior messages."),
}

#: The reference harness runs crew delegates as its own sub-agents, so the core's native path is tested too.
CREW: CrewCapabilities = {
    "native_subagents": True,
    "parallel_sessions": True,
    "structured_output": True,
    "streaming": False,
    "cost_reporting": False,
}


async def _loop(model: ScriptedModel, plan: SessionPlan, tools: list[BoundTool], gate: ToolCallGate) -> str:
    """Run the model/tool loop over a set of tools until the model answers. A call naming a native
    sub-agent runs that sub-agent's own loop, its delegation reported to the crew."""
    for _ in range(25):
        step = model.next()
        if not step.tool_calls:
            return step.text or ""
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
            if sub is not None:
                task = str(call.args.get("prompt", ""))
                delegation = await sub.delegation.before(task)
                if not delegation.allowed:
                    result, is_error = delegation.reason or "denied", True
                else:
                    model.saw_system_prompt(sub.plan.prompt)
                    answer = await _loop(model, sub.plan, sub.plan.tools, sub.plan.gate)
                    replied = await sub.delegation.after(task, answer)
                    result, is_error = replied.text, not replied.allowed
            else:
                assert tool is not None
                try:
                    result, is_error = await tool.invoke(call.args), False
                except Exception as error:
                    result, is_error = f"error: {error}", True
            after = await gate.after(info, result, is_error)
            model.saw_tool_result(result if after.allowed else denied_message("after_tool_call", after.reason))
    raise RuntimeError("too many model steps")


class ReferenceSession:
    def __init__(self, model: ScriptedModel, plan: SessionPlan) -> None:
        self.model = model
        self.plan = plan

    async def send(self, text: str) -> str:
        return await _loop(self.model, self.plan, self.plan.tools, self.plan.gate)

    async def close(self) -> None:
        pass


class ReferenceAdapter:
    id = "reference"
    capabilities = CAPABILITIES
    crew = CREW

    def __init__(self, model: ScriptedModel) -> None:
        self.model = model

    def prepare(self, agent) -> None:
        assert_supported(self.id, agent, self.capabilities)

    async def create_session(self, plan: SessionPlan) -> ReferenceSession:
        self.model.saw_system_prompt(plan.prompt)
        for skill in plan.skills:
            self.model.saw_skill(skill.name)
        # Native resume: the stored turns become the model's prior messages.
        for turn in plan.history:
            self.model.saw_history(turn.input, turn.output)
        return ReferenceSession(self.model, plan)
