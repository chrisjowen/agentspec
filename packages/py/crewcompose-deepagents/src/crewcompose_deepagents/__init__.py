"""agent/v1 harness adapter for LangChain Deep Agents (Python)."""

from __future__ import annotations

import dataclasses
import shutil
import tempfile
from collections.abc import Awaitable, Callable, Sequence
from typing import Any

from deepagents import create_deep_agent
from deepagents.backends import CompositeBackend, FilesystemBackend, StateBackend
from langchain.agents.middleware import AgentMiddleware
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage, ToolMessage
from langchain_core.tools import BaseTool, StructuredTool
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.errors import GraphBubbleUp
from langgraph.types import Command

from crewcompose_adapter import (
    BindingError,
    BoundTool,
    Capability,
    CapabilityMatrix,
    CrewCapabilities,
    HarnessTurn,
    IoDirection,
    IoSpec,
    MediaError,
    ModelOption,
    ModelPreferences,
    Part,
    Reasoning,
    ResolvedAgent,
    SessionPlan,
    SubAgentPlan,
    ToolCallGate,
    ToolCallInfo,
    assert_supported,
    check_parts,
    denied_message,
    file_parts,
    materialize_skills,
    select_model,
    stdio_environment,
    text_of,
)

from .media import content_text, from_blocks, has_media, to_blocks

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
    "model.prefer": Capability(
        "native", "First family in the model table becomes the `model` (a `provider:model` string or instance)."
    ),
    "model.reasoning": Capability(
        "native", "Mapped to Anthropic `effort` or OpenAI `reasoning_effort` by `resolve_model`."
    ),
    "model.min_context": Capability("native", "Families whose table entry has a smaller context window are skipped."),
    "model.fallback": Capability(
        "unsupported",
        "Not mapped yet: failed model calls are not reported to the runtime, so a declared fallback is refused.",
    ),
    "model.context": Capability(
        "unsupported",
        "Not mapped yet: Deep Agents' summarisation middleware is not driven by `model.context`, so a declared policy is refused.",
    ),
    "params": Capability("emulated", "Validated by the core; reach tools and handlers through their context."),
    "tools.function": Capability(
        "native", "`StructuredTool`s with the JSON Schema as `args_schema` and the host implementation."
    ),
    "tools.toolset": Capability("native", "Expanded by the core into function tools."),
    "tools.agent": Capability(
        "emulated",
        "A tool that runs the sub-agent as its own deep agent session (not the `task` tool, so guards match the tool name).",
    ),
    "tools.remote": Capability("emulated", "A LangChain tool the core binds to the remote agent (A2A, MCP or HTTP)."),
    "mcp.local": Capability("native", "Connected through `langchain-mcp-adapters` (stdio)."),
    "mcp.remote": Capability("native", "Connected through `langchain-mcp-adapters` (Streamable HTTP)."),
    "mcp.registered": Capability("native", "Resolved by the core to a local or remote server."),
    "mcp.tool_allowlist": Capability(
        "native", "Only listed tools are given to the agent; a listed tool the server lacks fails the session."
    ),
    "skills": Capability(
        "native", "Written to a directory mounted at `/skills/` and loaded by the deepagents skills middleware."
    ),
    "events.session": Capability("emulated", "Run by the core around the deep agent session."),
    "events.turn": Capability("emulated", "Run by the core around each `ainvoke`."),
    "events.tool": Capability(
        "native", "An `awrap_tool_call` middleware gates every tool call, including deepagents built-ins."
    ),
    "events.response": Capability("emulated", "Run by the core on the final message before it is returned."),
    "events.extension": Capability("emulated", "Fired by the host with `session.dispatch`."),
    "guards.ask": Capability(
        "emulated", "Resolved by the host approver inside the middleware (no checkpoint interrupt)."
    ),
    "limits.steps": Capability(
        "unsupported",
        "Not mapped yet: LangGraph's recursion limit is not driven by `max_steps`, so a declared one is refused.",
    ),
    "limits.tokens": Capability(
        "unsupported",
        "Not mapped yet: token usage is not reported to the runtime, so declared token limits are refused.",
    ),
    "extensions": Capability("emulated", "Applied by the core (prompt appliers)."),
    "memory": Capability(
        "emulated", "Recall and remember tools and automatic recall into the turn input, run by the core."
    ),
    "knowledge": Capability("emulated", "Search tools and automatic recall into the turn input, run by the core."),
    "sessions.resume": Capability("emulated", "The core puts the stored turns in the system prompt."),
    "workspace.fs": Capability(
        "emulated",
        "The core's workspace guard checks every tool call's path arguments in the middleware; the deepagents file tools work on an in-memory filesystem, not the host's.",
    ),
    "workspace.network": Capability(
        "emulated", "The core's workspace guard checks every tool call's URL arguments in the middleware."
    ),
    "output.json": Capability(
        "emulated",
        "The core adds a `respond` tool whose parameters are the schema, then validates the value and retries.",
    ),
    "output.ui": Capability(
        "emulated", "The core adds a `respond` tool for the ui@1 library's tree; the tree reaches the host unchanged."
    ),
    "io.input.image": Capability(
        "native",
        "Sent as a LangChain standard `image` content block (base64 and MIME type), in turns and tool results.",
    ),
    "io.input.audio": Capability(
        "native",
        "Sent as a standard `audio` content block; the chosen model must accept audio. MCP `audio` content fails the call (`langchain-mcp-adapters` does not convert it).",
    ),
    "io.input.video": Capability(
        "native", "Sent as a standard `video` content block; the chosen model must accept video."
    ),
    "io.input.file": Capability(
        "native", "Sent as a standard `file` content block (for example a PDF); the chosen model must accept the type."
    ),
    "io.output.image": Capability("native", "Read from the final AI message's standard `image` content blocks."),
    "io.output.audio": Capability("native", "Read from the final AI message's standard `audio` content blocks."),
    "io.output.video": Capability("native", "Read from the final AI message's standard `video` content blocks."),
    "io.output.file": Capability("native", "Read from the final AI message's standard `file` content blocks."),
}


#: What Deep Agents does for a crew: delegates run as `task` sub-agents of the lead.
CREW_CAPABILITIES: CrewCapabilities = {
    "native_subagents": True,
    "parallel_sessions": True,
    "structured_output": True,
    "streaming": False,
    "cost_reporting": False,
    "delegate_usage_reporting": False,
}

#: The deepagents tool that runs a sub-agent.
TASK_TOOL = "task"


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


def _structured_tool(bound: BoundTool) -> StructuredTool:
    """A LangChain tool for a bound tool. A result with files is a list of standard content blocks."""

    async def run(**kwargs: Any) -> str | list[dict[str, Any]]:
        parts = await bound.invoke_parts(kwargs)
        return to_blocks(parts) if file_parts(parts) else text_of(parts)

    return StructuredTool.from_function(
        coroutine=run, name=bound.name, description=bound.description, args_schema=bound.parameters
    )


def _langchain_tools(bound: Sequence[BoundTool], names: dict[str, ToolCallInfo]) -> list[BaseTool]:
    """LangChain tools for bound agent/v1 tools, recording each one's guard name."""
    tools: list[BaseTool] = []
    for b in bound:
        names[b.name] = ToolCallInfo(b.name, b.name, {})
        tools.append(_structured_tool(b))
    return tools


def _tool_message_of(result: Any) -> ToolMessage | None:
    """The tool message a tool call produced: the message itself, or the one inside a `Command` update (deepagents' `task` returns one)."""
    if isinstance(result, ToolMessage):
        return result
    if isinstance(result, Command) and isinstance(result.update, dict):
        return next((m for m in result.update.get("messages") or [] if isinstance(m, ToolMessage)), None)
    return None


def _with_tool_message(result: Any, message: ToolMessage) -> Any:
    """The same result with its tool message replaced."""
    if not isinstance(result, Command) or not isinstance(result.update, dict):
        return message
    messages = [message if isinstance(m, ToolMessage) else m for m in result.update.get("messages") or []]
    return dataclasses.replace(result, update={**result.update, "messages": messages})


class _Guards(AgentMiddleware):
    """Reports every tool call to a session's guards and hooks. For the lead, a `task` call to a crew
    delegate is reported under the delegate's name and runs the crew's delegation gate around the sub-agent."""

    def __init__(
        self, gate: ToolCallGate, names: dict[str, ToolCallInfo], io: IoSpec, subagents: Sequence[SubAgentPlan] = ()
    ) -> None:
        super().__init__()
        self._gate = gate
        # The model reads tool results, so their files are held to io.input.
        self._accepts = IoDirection(True, io.input.image, io.input.audio, io.input.video, io.input.file)
        self._names = names
        self._subagents = {s.name: s for s in subagents}

    @property
    def name(self) -> str:
        return "CrewComposeGuards"

    async def awrap_tool_call(self, request: Any, handler: Callable[[Any], Awaitable[Any]]) -> Any:
        call = request.tool_call
        args = call.get("args") or {}
        sub = self._subagents.get(str(args.get("subagent_type"))) if call["name"] == TASK_TOOL else None
        known = self._names.get(call["name"])
        if sub is not None:
            info = ToolCallInfo(call["name"], sub.name, args)
        else:
            info = ToolCallInfo(call["name"], known.tool if known else call["name"], args, known.mcp if known else None)

        def message(content: str, status: str) -> ToolMessage:
            return ToolMessage(content=content, tool_call_id=call["id"], name=call["name"], status=status)

        before = await self._gate.before(info)
        if not before.allowed:
            return message(denied_message("before_tool_call", before.reason), "error")
        task = str(args.get("description", ""))
        if sub is not None:
            delegation = await sub.delegation.before(task)
            if not delegation.allowed:
                return message(delegation.reason or "denied", "error")
        try:
            result = await handler(request)
        except GraphBubbleUp:
            raise
        except Exception as error:
            result = message(str(error), "error")
        reply = _tool_message_of(result)
        if reply is None:
            return result
        if sub is not None:
            text = content_text(reply.content)
            delegated = await sub.delegation.after(task, text)
            if not delegated.allowed or delegated.text != text:
                reply = message(delegated.text, "success" if delegated.allowed else "error")
                result = _with_tool_message(result, reply)
        # Files in any tool's result (MCP, built-ins) reach the model only if io.input accepts them.
        parts = (
            from_blocks(reply.content_blocks)
            if isinstance(reply.content, list) and has_media(reply.content_blocks)
            else []
        )
        refused = check_parts(self._accepts, parts, f'tool "{info.tool}" result (io.input)')
        if refused:
            reply = message(f"error: {MediaError(refused)}", "error")
            result = _with_tool_message(result, reply)
        after = await self._gate.after(
            info, content_text(reply.content), reply.status == "error", [] if refused else parts
        )
        if after.allowed:
            return result
        return _with_tool_message(result, message(denied_message("after_tool_call", after.reason), "error"))


class DeepAgentsSession:
    def __init__(self, agent: Any, thread_id: str, cleanup: Callable[[], None]) -> None:
        self._agent = agent
        self._config = {"configurable": {"thread_id": thread_id}, "recursion_limit": 100}
        self._cleanup = cleanup

    async def _turn(self, content: str | list[dict[str, Any]]) -> str | HarnessTurn:
        """One turn: the final message's text, and its parts when it has media blocks."""
        state = await self._agent.ainvoke({"messages": [{"role": "user", "content": content}]}, self._config)
        messages: list[BaseMessage] = state["messages"]
        if not messages:
            return ""
        last = messages[-1]
        if isinstance(last, AIMessage) and isinstance(last.content, list) and has_media(last.content_blocks):
            parts = from_blocks(last.content_blocks)
            return HarnessTurn(text_of(parts), parts=parts)
        return content_text(last.content)

    async def send(self, text: str) -> str | HarnessTurn:
        return await self._turn(text)

    async def send_parts(self, parts: list[Part]) -> str | HarnessTurn:
        """A turn with files: one user message of standard text and media blocks, in order."""
        return await self._turn(to_blocks(parts))

    async def close(self) -> None:
        self._cleanup()


class DeepAgentsAdapter:
    """The Deep Agents (LangChain deepagents, Python) strategy."""

    id = HARNESS
    capabilities = CAPABILITIES
    crew = CREW_CAPABILITIES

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
        return select_model(
            prefs, self._models, harness=HARNESS, default_family="claude-sonnet", override=self._override
        )

    def prepare(self, agent: ResolvedAgent) -> None:
        assert_supported(HARNESS, agent, CAPABILITIES)
        self._choose(agent.model)

    async def _model(self, plan: SessionPlan) -> DeepAgentsModel:
        choice = self._choose(plan.model)
        plan.fallback.current = choice.family
        if choice.substituted:
            notice = f"[{HARNESS}] agent {plan.agent.name}: model preferences replaced by the host's model override"
            if self._on_notice is not None:
                self._on_notice(notice)
            else:
                import warnings

                warnings.warn(notice, stacklevel=3)
        return (
            await self._resolve_model(choice.model, plan.model.reasoning if plan.model else None)
            if isinstance(choice.model, str)
            else choice.model
        )

    async def _subagent(self, sub: SubAgentPlan) -> dict[str, Any]:
        """A crew delegate as a deepagents sub-agent: its own prompt, model and tools, gated by its own guards."""
        names: dict[str, ToolCallInfo] = {}
        return {
            "name": sub.name,
            "description": sub.description,
            "system_prompt": sub.plan.prompt,
            "tools": _langchain_tools(sub.plan.tools, names),
            "model": await self._model(sub.plan),
            "middleware": [_Guards(sub.plan.gate, names, sub.plan.agent.io)],
        }

    async def create_session(self, plan: SessionPlan) -> DeepAgentsSession:
        model = await self._model(plan)
        names: dict[str, ToolCallInfo] = {}
        tools = _langchain_tools(plan.tools, names)
        subagents = [await self._subagent(sub) for sub in plan.subagents]

        if plan.mcp:
            from langchain_mcp_adapters.client import MultiServerMCPClient

            connections: dict[str, Any] = {}
            for server in plan.mcp:
                if server.transport == "stdio":
                    connections[server.name] = {
                        "transport": "stdio",
                        "command": server.command,
                        "args": server.args,
                        "env": stdio_environment(server.env),
                    }
                    if server.cwd is not None:
                        connections[server.name]["cwd"] = server.cwd
                else:
                    connections[server.name] = {
                        "transport": "streamable_http",
                        "url": server.url,
                        "headers": server.headers,
                    }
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
                skills_dir = tempfile.mkdtemp(prefix="crewcompose-skills-")
                materialize_skills(plan.skills, skills_dir)
                extra = {
                    "backend": CompositeBackend(
                        StateBackend(), {"/skills/": FilesystemBackend(root_dir=skills_dir, virtual_mode=True)}
                    ),
                    "skills": ["/skills/"],
                }

            agent = create_deep_agent(
                model=model,
                tools=tools,
                system_prompt=plan.prompt,
                middleware=[_Guards(plan.gate, names, plan.agent.io, plan.subagents)],
                checkpointer=InMemorySaver(),
                name=plan.agent.name,
                **({"subagents": subagents} if subagents else {}),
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


__all__ = [
    "CAPABILITIES",
    "CREW_CAPABILITIES",
    "DEFAULT_MODELS",
    "HARNESS",
    "TASK_TOOL",
    "DeepAgentsAdapter",
    "DeepAgentsModel",
    "default_resolve_model",
    "mcp_tool_name",
]
