"""agent/v1 harness adapter for the Claude Agent SDK (Python)."""

from __future__ import annotations

import asyncio
import dataclasses
import json
import re
import shutil
import tempfile
import time
import warnings
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any

from claude_agent_sdk import (
    AgentDefinition,
    ClaudeAgentOptions,
    ClaudeSDKClient,
    HookMatcher,
    PermissionResultDeny,
    ResultMessage,
    SdkMcpTool,
    Transport,
    create_sdk_mcp_server,
)

from crewcompose_adapter import (
    BindingError,
    BoundTool,
    Capability,
    CapabilityMatrix,
    CrewCapabilities,
    HarnessTurn,
    IoDirection,
    McpServerSpec,
    MediaError,
    ModelOption,
    ModelPreferences,
    Part,
    ResolvedAgent,
    SessionPlan,
    SubAgentPlan,
    ToolArguments,
    ToolCallGate,
    ToolCallInfo,
    assert_supported,
    check_parts,
    denied_message,
    materialize_skills,
    select_model,
)

from .media import IMAGE_TYPES, content_text, mcp_content, response_blocks, response_files, user_content

HARNESS = "claude-agent-sdk"

#: The in-process MCP server that carries the agent's function and agent tools.
TOOLS_SERVER = "agent_tools"

#: Families served out of the box: Claude Code's model aliases.
DEFAULT_MODELS: dict[str, ModelOption[str]] = {
    "claude-opus": ModelOption("opus", 200_000),
    "claude-sonnet": ModelOption("sonnet", 200_000),
    "claude-haiku": ModelOption("haiku", 200_000),
}

CAPABILITIES: CapabilityMatrix = {
    "prompt": Capability("native", "Passed as `system_prompt` (replaces Claude Code's default prompt)."),
    "model.prefer": Capability(
        "native",
        "First Claude family becomes the `model` alias (`opus`, `sonnet`, `haiku`); other families are refused.",
    ),
    "model.reasoning": Capability("native", "Passed as `effort`."),
    "model.min_context": Capability("native", "Families whose table entry has a smaller context window are skipped."),
    "model.fallback": Capability(
        "unsupported",
        "Not mapped yet: the SDK's own model fallback is not driven by `model.fallback`, so a declared one is refused.",
    ),
    "model.context": Capability(
        "unsupported",
        "Not mapped yet: the SDK compacts on its own, so a declared context policy is refused rather than overridden silently.",
    ),
    "params": Capability("emulated", "Validated by the core; reach tools and handlers through their context."),
    "tools.function": Capability(
        "native", f"Served by an in-process SDK MCP server (`{TOOLS_SERVER}`) with the JSON Schema as `input_schema`."
    ),
    "tools.toolset": Capability("native", "Expanded by the core into function tools."),
    "tools.agent": Capability(
        "emulated",
        "A tool that runs the sub-agent in its own SDK session (not an `agents` definition, so guards match the tool name).",
    ),
    "tools.remote": Capability(
        "emulated", f"A tool on the `{TOOLS_SERVER}` server that the core binds to the remote agent (A2A, MCP or HTTP)."
    ),
    "mcp.local": Capability("native", "Passed in `mcp_servers` (stdio)."),
    "mcp.remote": Capability("native", "Passed in `mcp_servers` (http)."),
    "mcp.registered": Capability("native", "Resolved by the core to a local or remote server."),
    "mcp.tool_allowlist": Capability(
        "emulated",
        "Unlisted tools are denied in PreToolUse (Claude Code has no per-server tool filter); listed tools are checked with `get_mcp_status()` at session start.",
    ),
    "skills": Capability(
        "native", "Packaged as a local plugin (`plugins`) with `setting_sources=[]`, so only the agent's skills load."
    ),
    "events.session": Capability("emulated", "Run by the core around the SDK client session."),
    "events.turn": Capability("emulated", "Run by the core around each `client.query`."),
    "events.tool": Capability(
        "native", "PreToolUse (permissionDecision allow/deny) and PostToolUse (updated tool output) hook callbacks."
    ),
    "events.response": Capability("emulated", "Run by the core on the `ResultMessage` text before it is returned."),
    "events.extension": Capability("emulated", "Fired by the host with `session.dispatch`."),
    "guards.ask": Capability("emulated", "Resolved by the host approver inside the PreToolUse callback."),
    "limits.steps": Capability(
        "unsupported",
        "Not mapped yet: the SDK's `max_turns` is not driven by `max_steps`, so a declared one is refused.",
    ),
    "limits.tokens": Capability(
        "unsupported", "Not mapped yet: token usage is not reported per call, so declared token limits are refused."
    ),
    "extensions": Capability("emulated", "Applied by the core (prompt appliers)."),
    "memory": Capability(
        "emulated", "Recall and remember tools and automatic recall into the turn input, run by the core."
    ),
    "knowledge": Capability("emulated", "Search tools and automatic recall into the turn input, run by the core."),
    "sessions.resume": Capability("emulated", "The core puts the stored turns in the system prompt."),
    "workspace.fs": Capability(
        "emulated",
        "The core's workspace guard checks every tool call's path arguments in PreToolUse, Claude Code's file tools included; Bash is denied while a required workspace applies.",
    ),
    "workspace.network": Capability(
        "emulated",
        "The core's workspace guard checks every tool call's URL arguments in PreToolUse, WebFetch included.",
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
        "JPEG, PNG, GIF and WebP as `image` blocks in the user message; tool results return them as MCP `image` content.",
    ),
    "io.input.audio": Capability("unsupported", "Claude Code passes no audio to the model."),
    "io.input.video": Capability("unsupported", "Claude Code passes no video to the model."),
    "io.input.file": Capability(
        "native", "PDF and text files as `document` blocks in the user message; tool results carry images only."
    ),
    "io.output.image": Capability("unsupported", "Claude Code answers with text only."),
    "io.output.audio": Capability("unsupported", "Claude Code answers with text only."),
    "io.output.video": Capability("unsupported", "Claude Code answers with text only."),
    "io.output.file": Capability("unsupported", "Claude Code answers with text only."),
}

#: The path and URL arguments of Claude Code's built-in tools, for the workspace guard. Bash cannot be checked.
BUILTIN_TOOL_ARGUMENTS: dict[str, ToolArguments] = {
    "Read": ToolArguments(paths={"file_path": "read"}),
    "Write": ToolArguments(paths={"file_path": "write"}),
    "Edit": ToolArguments(paths={"file_path": "write"}),
    "MultiEdit": ToolArguments(paths={"file_path": "write"}),
    "NotebookEdit": ToolArguments(paths={"notebook_path": "write"}),
    "Glob": ToolArguments(paths={"path": "read"}),
    "Grep": ToolArguments(paths={"path": "read"}),
    "LS": ToolArguments(paths={"path": "read"}),
    "WebFetch": ToolArguments(urls=("url",)),
    "Bash": ToolArguments(unbounded=True),
}


#: What the Claude Agent SDK does for a crew: delegates run as `agents` sub-agents of the lead
#: (through Claude Code's Agent tool), and each turn reports its cost.
CREW_CAPABILITIES: CrewCapabilities = {
    "native_subagents": True,
    "parallel_sessions": True,
    "structured_output": True,
    "streaming": False,
    "cost_reporting": True,
    # The SDK reports total_cost_usd for the lead's whole turn, not a native delegate's own share.
    "delegate_usage_reporting": False,
}

#: Claude Code's tool for running a sub-agent (`Task` in older releases).
AGENT_TOOLS = ("Agent", "Task")


def delegate_tool_name(delegate: str, tool: str) -> str:
    """The name a crew delegate's tool gets on the in-process server: `<delegate>__<tool>`."""
    return f"{delegate}__{tool}"


def mcp_tool_name(server: str, tool: str) -> str:
    """Claude Code's name for an MCP tool."""
    return f"mcp__{server}__{tool}"


def _sdk_tool(bound: BoundTool) -> SdkMcpTool[Any]:
    """A bound tool on the in-process server. Images in its result are MCP `image` content."""

    async def handler(args: dict[str, Any]) -> dict[str, Any]:
        try:
            return {"content": mcp_content(bound.name, await bound.invoke_parts(args))}
        except Exception as error:
            return {"content": [{"type": "text", "text": f"error: {error}"}], "is_error": True}

    # The SDK only treats a dict as JSON Schema when it has "type" and "properties".
    schema = {"type": "object", "properties": {}, **bound.parameters}
    return SdkMcpTool(name=bound.name, description=bound.description, input_schema=schema, handler=handler)


class ClaudeSession:
    def __init__(self, client: ClaudeSDKClient, cleanup: Callable[[], None]) -> None:
        self._client = client
        self._cleanup = cleanup

    async def send(self, text: str) -> HarnessTurn:
        await self._client.query(text)
        return await self._answer()

    async def send_parts(self, parts: list[Part]) -> HarnessTurn:
        """A turn with files: one streamed user message of Messages API content blocks, in order."""
        content = user_content(parts)

        async def message() -> AsyncIterator[dict[str, Any]]:
            yield {"type": "user", "message": {"role": "user", "content": content}, "parent_tool_use_id": None}

        await self._client.query(message())
        return await self._answer()

    async def _answer(self) -> HarnessTurn:
        async for message in self._client.receive_response():
            if isinstance(message, ResultMessage):
                if message.subtype == "success" and not message.is_error:
                    return HarnessTurn(message.result or "", message.total_cost_usd)
                raise RuntimeError(f"{HARNESS}: {message.subtype}: {'; '.join(message.errors or [])}")
        raise RuntimeError(f"{HARNESS}: Claude Code ended the session before answering")

    async def close(self) -> None:
        try:
            await self._client.disconnect()
        finally:
            self._cleanup()


class ClaudeAgentSdkAdapter:
    """The Claude Agent SDK (Python) strategy."""

    id = HARNESS
    capabilities = CAPABILITIES
    crew = CREW_CAPABILITIES
    tool_arguments = BUILTIN_TOOL_ARGUMENTS

    def __init__(
        self,
        *,
        models: dict[str, ModelOption[str]] | None = None,
        model: str | None = None,
        builtin_tools: list[str] | None = None,
        cwd: str | None = None,
        max_turns: int | None = None,
        transport: Callable[[ClaudeAgentOptions], Transport] | None = None,
        sdk_options: dict[str, Any] | None = None,
        mcp_connect_timeout: float = 30.0,
        on_notice: Callable[[str], None] | None = None,
    ) -> None:
        """
        * `models`: model families the host can serve (Claude Code model names or aliases), merged over DEFAULT_MODELS.
        * `model`: force a Claude Code model name; recorded as a substitution and reported through `on_notice`.
        * `builtin_tools`: Claude Code built-in tools to enable (Read, Bash, ...). Default none: the agent has only its own tools.
        * `transport`: build a custom SDK Transport from the options (used by the offline tests).
        * `sdk_options`: extra ClaudeAgentOptions fields, applied last.
        """
        self._models = {**DEFAULT_MODELS, **(models or {})}
        self._override = model
        self._builtin_tools = builtin_tools or []
        self._cwd = cwd
        self._max_turns = max_turns
        self._transport = transport
        self._sdk_options = sdk_options or {}
        self._mcp_connect_timeout = mcp_connect_timeout
        self._on_notice = on_notice

    def _choose(self, prefs: ModelPreferences | None):
        return select_model(
            prefs, self._models, harness=HARNESS, default_family="claude-sonnet", override=self._override
        )

    def prepare(self, agent: ResolvedAgent) -> None:
        assert_supported(HARNESS, agent, CAPABILITIES)
        if agent.tools and any(s.name == TOOLS_SERVER for s in agent.mcp):
            raise BindingError(
                f'{HARNESS}: the MCP server name "{TOOLS_SERVER}" is reserved for the agent\'s own tools'
            )
        self._choose(agent.model)

    async def create_session(self, plan: SessionPlan) -> ClaudeSession:
        choice = self._choose(plan.model)
        plan.fallback.current = choice.family
        if choice.substituted:
            notice = f"[{HARNESS}] agent {plan.agent.name}: model preferences replaced by the host's model override"
            if self._on_notice is not None:
                self._on_notice(notice)
            else:
                warnings.warn(notice, stacklevel=2)

        allow_lists = {s.name: s.tools for s in plan.mcp}

        def accepts(owner: str | None) -> IoDirection:
            """What a tool result may carry: the calling session's io.input (a delegate's own, for its tools)."""
            io = (subagents[owner].plan if owner is not None else plan).agent.io.input
            return IoDirection(True, io.image, io.audio, io.video, io.file)

        subagents = {s.name: s for s in plan.subagents}

        def describe(
            name: str, args: dict[str, Any]
        ) -> tuple[ToolCallInfo, ToolCallGate, str | None, SubAgentPlan | None]:
            """Which session a tool call belongs to and how guards name it: (info, gate, owning delegate, delegated sub-agent).

            A crew delegate's tools are `<delegate>__<tool>` on the in-process server and are gated by
            the delegate's own guards; an Agent call to a delegate is reported under the delegate's name.
            """
            match = re.fullmatch(r"mcp__(.+?)__(.+)", name, flags=re.S)
            if match and match[1] == TOOLS_SERVER:
                owned = re.fullmatch(r"(.+?)__(.+)", match[2], flags=re.S)
                owner = subagents.get(owned[1]) if owned else None
                if owned and owner is not None:
                    return ToolCallInfo(name, owned[2], args), owner.plan.gate, owner.name, None
                return ToolCallInfo(name, match[2], args), plan.gate, None, None
            if match:
                return ToolCallInfo(name, match[2], args, match[1]), plan.gate, None, None
            sub = subagents.get(str(args.get("subagent_type"))) if name in AGENT_TOOLS else None
            if sub is not None:
                return ToolCallInfo(name, sub.name, args), plan.gate, None, sub
            return ToolCallInfo(name, name, args), plan.gate, None, None

        def deny(reason: str) -> dict[str, Any]:
            return {
                "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": "deny",
                    "permissionDecisionReason": reason,
                }
            }

        async def pre(data: dict[str, Any], _tool_use_id: str | None, _context: Any) -> dict[str, Any]:
            info, gate, owner, sub = describe(data["tool_name"], data.get("tool_input") or {})
            # A delegate's tools are for that delegate only.
            if owner is not None and data.get("agent_type") != owner:
                return deny(f"{info.tool} belongs to {owner}; only that sub-agent may call it")
            allow_list = allow_lists.get(info.mcp) if info.mcp is not None else None
            if allow_list is not None and info.tool not in allow_list:
                allowed, reason = False, f'"{info.tool}" is not in the agent\'s allow-list for mcp server "{info.mcp}"'
            else:
                decision = await gate.before(info)
                allowed, reason = decision.allowed, decision.reason
            if not allowed:
                return deny(denied_message("before_tool_call", reason))
            if sub is not None:
                delegation = await sub.delegation.before(str(info.args.get("prompt", "")))
                if not delegation.allowed:
                    return deny(delegation.reason or "denied")
            return {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow"}}

        async def post(data: dict[str, Any], _tool_use_id: str | None, _context: Any) -> dict[str, Any]:
            info, gate, owner, sub = describe(data["tool_name"], data.get("tool_input") or {})
            tool_response = data.get("tool_response")
            is_error = isinstance(tool_response, dict) and tool_response.get("isError") is True
            text = content_text(tool_response)
            replaced = False
            # Images an MCP server returns reach the model only if io.input accepts them.
            parts: list[Part] = list(response_files(response_blocks(tool_response) or []))
            refused = check_parts(accepts(owner), parts, f'tool "{info.tool}" result (io.input)')
            if refused:
                text = f"error: {MediaError(refused)}"
                is_error = replaced = True
                parts = []
            if sub is not None:
                delegated = await sub.delegation.after(str(info.args.get("prompt", "")), text)
                replaced = replaced or delegated.text != text
                text = delegated.text
                is_error = is_error or not delegated.allowed
            decision = await gate.after(info, text, is_error, parts)
            if decision.allowed and not replaced:
                return {}
            replacement = text if decision.allowed else denied_message("after_tool_call", decision.reason)
            output: dict[str, Any] = {"hookEventName": "PostToolUse"}
            if data["tool_name"].startswith("mcp__"):
                output["updatedMCPToolOutput"] = {"content": [{"type": "text", "text": replacement}]}
            else:
                output["updatedToolOutput"] = replacement
            return {"hookSpecificOutput": output}

        async def post_failure(data: dict[str, Any], _tool_use_id: str | None, _context: Any) -> dict[str, Any]:
            info, gate, _owner, sub = describe(data["tool_name"], data.get("tool_input") or {})
            if sub is not None:
                await sub.delegation.after(str(info.args.get("prompt", "")), data.get("error") or "")
            decision = await gate.after(info, data.get("error") or "", True)
            if decision.allowed:
                return {}
            output = {
                "hookEventName": "PostToolUseFailure",
                "additionalContext": denied_message("after_tool_call", decision.reason),
            }
            return {"hookSpecificOutput": output}

        async def deny_unasked(tool_name: str, _input: dict[str, Any], _context: Any) -> PermissionResultDeny:
            # Anything a hook did not allow fails closed.
            return PermissionResultDeny(message=f"{tool_name} was not allowed by the agent's guards")

        # The delegates' tools share the in-process server, named for their delegate.
        served = [
            *plan.tools,
            *(
                dataclasses.replace(t, name=delegate_tool_name(s.name, t.name))
                for s in plan.subagents
                for t in s.plan.tools
            ),
        ]
        agents: dict[str, AgentDefinition] = {}
        for sub in plan.subagents:
            sub_choice = self._choose(sub.plan.model)
            agents[sub.name] = AgentDefinition(
                description=sub.description,
                prompt=sub.plan.prompt,
                tools=[mcp_tool_name(TOOLS_SERVER, delegate_tool_name(sub.name, t.name)) for t in sub.plan.tools],
                model="inherit" if sub_choice.substituted else sub_choice.model,
            )

        mcp_servers: dict[str, Any] = {}
        if served:
            mcp_servers[TOOLS_SERVER] = create_sdk_mcp_server(TOOLS_SERVER, tools=[_sdk_tool(t) for t in served])
        for server in plan.mcp:
            if server.transport == "stdio":
                mcp_servers[server.name] = {
                    "type": "stdio",
                    "command": server.command,
                    "args": server.args,
                    "env": server.env,
                }
            else:
                mcp_servers[server.name] = {"type": "http", "url": server.url, "headers": server.headers}

        plugin_dir: str | None = None
        if plan.skills:
            plugin_dir = tempfile.mkdtemp(prefix="crewcompose-claude-plugin-")
            manifest = Path(plugin_dir, ".claude-plugin", "plugin.json")
            manifest.parent.mkdir(parents=True)
            manifest.write_text(
                json.dumps(
                    {
                        "name": "crewcompose-skills",
                        "version": "0.1.0",
                        "description": f"Skills of agent {plan.agent.name}",
                    }
                )
            )
            materialize_skills(plan.skills, Path(plugin_dir, "skills"))

        fields: dict[str, Any] = {
            "system_prompt": plan.prompt,
            "model": choice.model,
            "tools": [*self._builtin_tools, *(["Agent"] if plan.subagents else [])],
            "mcp_servers": mcp_servers,
            "hooks": {
                "PreToolUse": [HookMatcher(hooks=[pre])],
                "PostToolUse": [HookMatcher(hooks=[post])],
                "PostToolUseFailure": [HookMatcher(hooks=[post_failure])],
            },
            "can_use_tool": deny_unasked,
            "setting_sources": [],
            "plugins": [{"type": "local", "path": plugin_dir}] if plugin_dir else [],
        }
        if agents:
            fields["agents"] = agents
        if plan.model is not None and plan.model.reasoning is not None:
            fields["effort"] = plan.model.reasoning
        cwd = self._cwd if self._cwd is not None else plan.workspace.cwd if plan.workspace is not None else None
        if cwd is not None:
            fields["cwd"] = cwd
        if self._max_turns is not None:
            fields["max_turns"] = self._max_turns
        options = ClaudeAgentOptions(**{**fields, **self._sdk_options})

        def cleanup() -> None:
            if plugin_dir is not None:
                shutil.rmtree(plugin_dir, ignore_errors=True)

        client = ClaudeSDKClient(options, transport=self._transport(options) if self._transport else None)
        try:
            await client.connect()
            if plan.mcp:
                await self._check_mcp(client, plan.mcp)
        except BaseException:
            await client.disconnect()
            cleanup()
            raise
        return ClaudeSession(client, cleanup)

    async def _check_mcp(self, client: ClaudeSDKClient, servers: list[McpServerSpec]) -> None:
        deadline = time.monotonic() + self._mcp_connect_timeout
        while True:
            status = {s["name"]: s for s in (await client.get_mcp_status()).get("mcpServers", [])}
            if any(status.get(s.name, {}).get("status") == "pending" for s in servers) and time.monotonic() < deadline:
                await asyncio.sleep(0.2)
                continue
            for server in servers:
                st = status.get(server.name)
                if st is None or st.get("status") != "connected":
                    state = st.get("status") if st else "unknown"
                    raise BindingError(
                        f'mcp server "{server.name}" did not connect ({state}{": " + st["error"] if st and st.get("error") else ""})'
                    )
                published = [t["name"] for t in st.get("tools") or []]
                missing = [t for t in server.tools or [] if t not in published]
                if missing:
                    raise BindingError(f'mcp server "{server.name}" does not publish {", ".join(missing)}')
            return


__all__ = [
    "AGENT_TOOLS",
    "CAPABILITIES",
    "CREW_CAPABILITIES",
    "DEFAULT_MODELS",
    "HARNESS",
    "IMAGE_TYPES",
    "TOOLS_SERVER",
    "ClaudeAgentSdkAdapter",
    "delegate_tool_name",
    "mcp_tool_name",
]
