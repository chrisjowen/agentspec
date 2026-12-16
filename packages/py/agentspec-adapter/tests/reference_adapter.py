"""A minimal in-memory harness: the smallest possible strategy, used to test the shared runtime."""

from __future__ import annotations

from agentspec_adapter import Capability, SessionPlan, ToolCallInfo, assert_supported, denied_message
from agentspec_adapter.conformance import ScriptedModel

_native = Capability("native", "Handled by the reference loop or the core.")
_none = Capability("unsupported", "The reference harness has no MCP client.")

CAPABILITIES = {
    part: (_none if part.startswith("mcp.") else _native)
    for part in (
        "prompt", "model.prefer", "model.reasoning", "model.min_context", "params", "tools.function", "tools.toolset",
        "tools.agent", "mcp.local", "mcp.remote", "mcp.registered", "mcp.tool_allowlist", "skills", "events.session",
        "events.turn", "events.tool", "events.response", "events.extension", "guards.ask", "extensions",
    )
}


class ReferenceSession:
    def __init__(self, model: ScriptedModel, plan: SessionPlan) -> None:
        self.model = model
        self.plan = plan

    async def send(self, text: str) -> str:
        for _ in range(25):
            step = self.model.next()
            if not step.tool_calls:
                return step.text or ""
            for call in step.tool_calls:
                tool = next((t for t in self.plan.tools if t.name == call.name), None)
                if tool is None:
                    self.model.saw_tool_result(f"unknown tool {call.name}")
                    continue
                info = ToolCallInfo(call.name, call.name, call.args)
                before = await self.plan.gate.before(info)
                if not before.allowed:
                    self.model.saw_tool_result(denied_message("before_tool_call", before.reason))
                    continue
                try:
                    result, is_error = await tool.invoke(call.args), False
                except Exception as error:
                    result, is_error = f"error: {error}", True
                after = await self.plan.gate.after(info, result, is_error)
                self.model.saw_tool_result(result if after.allowed else denied_message("after_tool_call", after.reason))
        raise RuntimeError("too many model steps")

    async def close(self) -> None:
        pass


class ReferenceAdapter:
    id = "reference"
    capabilities = CAPABILITIES

    def __init__(self, model: ScriptedModel) -> None:
        self.model = model

    def prepare(self, agent) -> None:
        assert_supported(self.id, agent, self.capabilities)

    async def create_session(self, plan: SessionPlan) -> ReferenceSession:
        self.model.saw_system_prompt(plan.prompt)
        for skill in plan.skills:
            self.model.saw_skill(skill.name)
        return ReferenceSession(self.model, plan)
