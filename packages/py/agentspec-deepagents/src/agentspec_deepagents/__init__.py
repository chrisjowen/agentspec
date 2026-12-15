"""agent/v1 harness adapter for LangChain Deep Agents (Python)."""

from __future__ import annotations

import os
import shutil
import tempfile
from collections.abc import Awaitable, Callable
from typing import Any

from deepagents import create_deep_agent
from deepagents.backends import CompositeBackend, FilesystemBackend, StateBackend
from langchain.agents.middleware import AgentMiddleware
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import BaseMessage, ToolMessage
from langchain_core.tools import BaseTool, StructuredTool
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.errors import GraphBubbleUp

from agentspec_adapter import (
    BindingError,
    BoundTool,
    Capability,
    CapabilityMatrix,
    ModelOption,
    ModelPreferences,
    Reasoning,
    ResolvedAgent,
    SessionPlan,
    ToolCallInfo,
    assert_supported,
    denied_message,
    materialize_skills,
    select_model,
)

HARNESS = "deepagents"

#: A model a family maps to: a `provider:model` string for `init_chat_model`, or a chat model instance.
DeepAgentsModel = str | BaseChatModel

#: Families served out of the box. Hosts override these with `models`.
DEFAULT_MODELS: dict[str, ModelOption[DeepAgentsModel]] = {
    "claude-opus": ModelOption("anthropic:claude-opus-5-5", 200_000),
    "claude-sonnet": ModelOption("anthropic:claude-sonnet-5", 200_000),
    "claude-haiku": ModelOption("anthropic:claude-haiku-4-5", 200_000),
    "gpt-5": ModelOption("openai:gpt-5", 400_000),
}

CAPABILITIES: CapabilityMatrix = {
    "prompt": Capability("native", "Passed as `system_prompt`; deepagents adds its own base prompt after it."),
    "model.prefer": Capability("native", "First family in the model table becomes the `model` (a `provider:model` string or instance)."),
    "model.reasoning": Capability("native", "Mapped to Anthropic `effort` or OpenAI `reasoning_effort` by `resolve_model`."),
    "model.min_context": Capability("native", "Families whose table entry has a smaller context window are skipped."),
    "params": Capability("emulated", "Validated by the core; reach tools and handlers through their context."),
    "tools.function": Capability("native", "`StructuredTool`s with the JSON Schema as `args_schema` and the host implementation."),
    "tools.toolset": Capability("native", "Expanded by the core into function tools."),
    "tools.agent": Capability("emulated", "A tool that runs the sub-agent as its own deep agent session (not the `task` tool, so guards match the tool name)."),
    "mcp.local": Capability("native", "Connected through `langchain-mcp-adapters` (stdio)."),
    "mcp.remote": Capability("native", "Connected through `langchain-mcp-adapters` (Streamable HTTP)."),
    "mcp.registered": Capability("native", "Resolved by the core to a local or remote server."),
    "mcp.tool_allowlist": Capability("native", "Only listed tools are given to the agent; a listed tool the server lacks fails the session."),
    "skills": Capability("native", "Written to a directory mounted at `/skills/` and loaded by the deepagents skills middleware."),
    "events.session": Capability("emulated", "Run by the core around the deep agent session."),
    "events.turn": Capability("emulated", "Run by the core around each `ainvoke`."),
    "events.tool": Capability("native", "An `awrap_tool_call` middleware gates every tool call, including deepagents built-ins."),
    "events.response": Capability("emulated", "Run by the core on the final message before it is returned."),
    "events.extension": Capability("emulated", "Fired by the host with `session.dispatch`."),
    "guards.ask": Capability("emulated", "Resolved by the host approver inside the middleware (no checkpoint interrupt)."),
    "extensions": Capability("emulated", "Applied by the core (prompt appliers)."),
}


def mcp_tool_name(server: str, tool: str) -> str:
    """The harness name agent/v1 MCP tools get: `mcp__<server>__<tool>`."""
    return f"mcp__{server}__{tool}"


async def default_resolve_model(model: str, reasoning: Reasoning | None) -> DeepAgentsModel:
    """Default reasoning mapping: Anthropic `effort`, OpenAI `reasoning_effort`; otherwise the string is left to deepagents."""
    if reasoning is None:
        return model
    from langchain.chat_models import init_chat_model

    if model.startswith("anthropic:"):
        return init_chat_model(model, effort=reasoning)
    if model.startswith("openai:"):
        return init_chat_model(model, reasoning_effort="high" if reasoning == "xhigh" else reasoning)
    return model


def _content_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(block if isinstance(block, str) else str(block.get("text", block)) if isinstance(block, dict) else str(block) for block in content)
    return str(content)


def _structured_tool(bound: BoundTool) -> StructuredTool:
    async def run(**kwargs: Any) -> str:
        return await bound.invoke(kwargs)

    return StructuredTool.from_function(coroutine=run, name=bound.name, description=bound.description, args_schema=bound.parameters)


class _Guards(AgentMiddleware):
    """Reports every tool call to the session's guards and hooks."""

    def __init__(self, plan: SessionPlan, names: dict[str, ToolCallInfo]) -> None:
        super().__init__()
        self._plan = plan
        self._names = names

    @property
    def name(self) -> str:
        return "AgentspecGuards"

    async def awrap_tool_call(self, request: Any, handler: Callable[[Any], Awaitable[Any]]) -> Any:
        call = request.tool_call
        known = self._names.get(call["name"])
        info = ToolCallInfo(call["name"], known.tool if known else call["name"], call.get("args") or {}, known.mcp if known else None)
        before = await self._plan.gate.before(info)
        if not before.allowed:
            return ToolMessage(content=denied_message("before_tool_call", before.reason), tool_call_id=call["id"], name=call["name"], status="error")
        try:
            result = await handler(request)
        except GraphBubbleUp:
            raise
        except Exception as error:
            result = ToolMessage(content=str(error), tool_call_id=call["id"], name=call["name"], status="error")
        if not isinstance(result, ToolMessage):
            return result
        after = await self._plan.gate.after(info, _content_text(result.content), result.status == "error")
        if after.allowed:
            return result
        return ToolMessage(content=denied_message("after_tool_call", after.reason), tool_call_id=call["id"], name=call["name"], status="error")


class DeepAgentsSession:
    def __init__(self, agent: Any, thread_id: str, cleanup: Callable[[], None]) -> None:
        self._agent = agent
        self._config = {"configurable": {"thread_id": thread_id}, "recursion_limit": 100}
        self._cleanup = cleanup

    async def send(self, text: str) -> str:
        state = await self._agent.ainvoke({"messages": [{"role": "user", "content": text}]}, self._config)
        messages: list[BaseMessage] = state["messages"]
        return _content_text(messages[-1].content) if messages else ""

    async def close(self) -> None:
        self._cleanup()


class DeepAgentsAdapter:
    """The Deep Agents (LangChain deepagents, Python) strategy."""

    id = HARNESS
    capabilities = CAPABILITIES

    def __init__(
        self,
        *,
        models: dict[str, ModelOption[DeepAgentsModel]] | None = None,
        model: DeepAgentsModel | None = None,
        resolve_model: Callable[[str, Reasoning | None], Awaitable[DeepAgentsModel]] | None = None,
        on_notice: Callable[[str], None] | None = None,
    ) -> None:
        """
        * `models`: model families the host can serve, merged over DEFAULT_MODELS.
        * `model`: force a model (for example a fake in tests); recorded as a substitution and reported through `on_notice`.
        * `resolve_model`: turn a chosen `provider:model` string and the agent's reasoning level into what create_deep_agent receives.
        * `on_notice`: operator-visible notices, such as a model substitution. Defaults to a warning.
        """
        self._models = {**DEFAULT_MODELS, **(models or {})}
        self._override = model
        self._resolve_model = resolve_model or default_resolve_model
        self._on_notice = on_notice

    def _choose(self, prefs: ModelPreferences | None):
        return select_model(prefs, self._models, harness=HARNESS, default_family="claude-sonnet", override=self._override)

    def prepare(self, agent: ResolvedAgent) -> None:
        assert_supported(HARNESS, agent, CAPABILITIES)
        self._choose(agent.model)

    async def create_session(self, plan: SessionPlan) -> DeepAgentsSession:
        choice = self._choose(plan.model)
        if choice.substituted:
            notice = f"[{HARNESS}] agent {plan.agent.name}: model preferences replaced by the host's model override"
            if self._on_notice is not None:
                self._on_notice(notice)
            else:
                import warnings

                warnings.warn(notice, stacklevel=2)
        model = await self._resolve_model(choice.model, plan.model.reasoning if plan.model else None) if isinstance(choice.model, str) else choice.model

        names: dict[str, ToolCallInfo] = {}
        tools: list[BaseTool] = []
        for bound in plan.tools:
            names[bound.name] = ToolCallInfo(bound.name, bound.name, {})
            tools.append(_structured_tool(bound))

        if plan.mcp:
            from langchain_mcp_adapters.client import MultiServerMCPClient

            connections: dict[str, Any] = {}
            for server in plan.mcp:
                if server.transport == "stdio":
                    connections[server.name] = {"transport": "stdio", "command": server.command, "args": server.args, "env": {**os.environ, **server.env}}
                else:
                    connections[server.name] = {"transport": "streamable_http", "url": server.url, "headers": server.headers}
            # Stateless: it opens and closes its own session per tool call, so there is nothing to close here.
            client = MultiServerMCPClient(connections)
            for server in plan.mcp:
                published = await client.get_tools(server_name=server.name)
                missing = [t for t in server.tools or [] if not any(p.name == t for p in published)]
                if missing:
                    raise BindingError(f'mcp server "{server.name}" does not publish {", ".join(missing)}')
                for tool in published:
                    if server.tools is not None and tool.name not in server.tools:
                        continue
                    harness_name = mcp_tool_name(server.name, tool.name)
                    names[harness_name] = ToolCallInfo(harness_name, tool.name, {}, server.name)
                    tool.name = harness_name
                    tools.append(tool)

        skills_dir: str | None = None
        extra: dict[str, Any] = {}
        try:
            if plan.skills:
                skills_dir = tempfile.mkdtemp(prefix="agentspec-skills-")
                materialize_skills(plan.skills, skills_dir)
                extra = {"backend": CompositeBackend(StateBackend(), {"/skills/": FilesystemBackend(root_dir=skills_dir, virtual_mode=True)}), "skills": ["/skills/"]}

            agent = create_deep_agent(
                model=model,
                tools=tools,
                system_prompt=plan.prompt,
                middleware=[_Guards(plan, names)],
                checkpointer=InMemorySaver(),
                name=plan.agent.name,
                **extra,
            )
        except Exception:
            if skills_dir is not None:
                shutil.rmtree(skills_dir, ignore_errors=True)
            raise

        def cleanup() -> None:
            if skills_dir is not None:
                shutil.rmtree(skills_dir, ignore_errors=True)

        return DeepAgentsSession(agent, plan.session_id, cleanup)


__all__ = ["CAPABILITIES", "DEFAULT_MODELS", "HARNESS", "DeepAgentsAdapter", "DeepAgentsModel", "default_resolve_model", "mcp_tool_name"]
