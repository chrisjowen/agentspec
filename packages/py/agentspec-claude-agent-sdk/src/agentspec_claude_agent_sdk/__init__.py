"""agent/v1 harness adapter for the Claude Agent SDK (Python)."""

from __future__ import annotations

import asyncio
import json
import shutil
import tempfile
import time
import warnings
from collections.abc import Callable
from pathlib import Path
from typing import Any

from claude_agent_sdk import (
    ClaudeAgentOptions,
    ClaudeSDKClient,
    HookMatcher,
    PermissionResultDeny,
    ResultMessage,
    SdkMcpTool,
    Transport,
    create_sdk_mcp_server,
)

from agentspec_adapter import (
    BindingError,
    BoundTool,
    Capability,
    CapabilityMatrix,
    McpServerSpec,
    ModelOption,
    ModelPreferences,
    ResolvedAgent,
    SessionPlan,
    ToolCallInfo,
    assert_supported,
    denied_message,
    materialize_skills,
    select_model,
)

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
    "model.prefer": Capability("native", "First Claude family becomes the `model` alias (`opus`, `sonnet`, `haiku`); other families are refused."),
    "model.reasoning": Capability("native", "Passed as `effort`."),
    "model.min_context": Capability("native", "Families whose table entry has a smaller context window are skipped."),
    "params": Capability("emulated", "Validated by the core; reach tools and handlers through their context."),
    "tools.function": Capability("native", f"Served by an in-process SDK MCP server (`{TOOLS_SERVER}`) with the JSON Schema as `input_schema`."),
    "tools.toolset": Capability("native", "Expanded by the core into function tools."),
    "tools.agent": Capability("emulated", "A tool that runs the sub-agent in its own SDK session (not an `agents` definition, so guards match the tool name)."),
    "mcp.local": Capability("native", "Passed in `mcp_servers` (stdio)."),
    "mcp.remote": Capability("native", "Passed in `mcp_servers` (http)."),
    "mcp.registered": Capability("native", "Resolved by the core to a local or remote server."),
    "mcp.tool_allowlist": Capability(
        "emulated",
        "Unlisted tools are denied in PreToolUse (Claude Code has no per-server tool filter); listed tools are checked with `get_mcp_status()` at session start.",
    ),
    "skills": Capability("native", "Packaged as a local plugin (`plugins`) with `setting_sources=[]`, so only the agent's skills load."),
    "events.session": Capability("emulated", "Run by the core around the SDK client session."),
    "events.turn": Capability("emulated", "Run by the core around each `client.query`."),
    "events.tool": Capability("native", "PreToolUse (permissionDecision allow/deny) and PostToolUse (updated tool output) hook callbacks."),
    "events.response": Capability("emulated", "Run by the core on the `ResultMessage` text before it is returned."),
    "events.extension": Capability("emulated", "Fired by the host with `session.dispatch`."),
    "guards.ask": Capability("emulated", "Resolved by the host approver inside the PreToolUse callback."),
    "extensions": Capability("emulated", "Applied by the core (prompt appliers)."),
}


def mcp_tool_name(server: str, tool: str) -> str:
    """Claude Code's name for an MCP tool."""
    return f"mcp__{server}__{tool}"


def _text_of(content: Any) -> str:
    if isinstance(content, list):
        return "\n".join(c["text"] if isinstance(c, dict) and isinstance(c.get("text"), str) else json.dumps(c) for c in content)
    if isinstance(content, dict) and "content" in content:
        return _text_of(content["content"])
    return content if isinstance(content, str) else json.dumps(content)


def _sdk_tool(bound: BoundTool) -> SdkMcpTool[Any]:
    async def handler(args: dict[str, Any]) -> dict[str, Any]:
        try:
            return {"content": [{"type": "text", "text": await bound.invoke(args)}]}
        except Exception as error:
            return {"content": [{"type": "text", "text": f"error: {error}"}], "is_error": True}

    # The SDK only treats a dict as JSON Schema when it has "type" and "properties".
    schema = {"type": "object", "properties": {}, **bound.parameters}
    return SdkMcpTool(name=bound.name, description=bound.description, input_schema=schema, handler=handler)


class ClaudeSession:
    def __init__(self, client: ClaudeSDKClient, cleanup: Callable[[], None]) -> None:
        self._client = client
        self._cleanup = cleanup

    async def send(self, text: str) -> str:
        await self._client.query(text)
        async for message in self._client.receive_response():
            if isinstance(message, ResultMessage):
                if message.subtype == "success" and not message.is_error:
                    return message.result or ""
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
        return select_model(prefs, self._models, harness=HARNESS, default_family="claude-sonnet", override=self._override)

    def prepare(self, agent: ResolvedAgent) -> None:
        assert_supported(HARNESS, agent, CAPABILITIES)
        if agent.tools and any(s.name == TOOLS_SERVER for s in agent.mcp):
            raise BindingError(f'{HARNESS}: the MCP server name "{TOOLS_SERVER}" is reserved for the agent\'s own tools')
        self._choose(agent.model)

    async def create_session(self, plan: SessionPlan) -> ClaudeSession:
        choice = self._choose(plan.model)
        if choice.substituted:
            notice = f"[{HARNESS}] agent {plan.agent.name}: model preferences replaced by the host's model override"
            if self._on_notice is not None:
                self._on_notice(notice)
            else:
                warnings.warn(notice, stacklevel=2)

        allow_lists = {s.name: s.tools for s in plan.mcp}

        def describe(name: str, args: dict[str, Any]) -> ToolCallInfo:
            if name.startswith("mcp__"):
                server, _, tool = name[len("mcp__") :].partition("__")
                return ToolCallInfo(name, tool, args, None if server == TOOLS_SERVER else server)
            return ToolCallInfo(name, name, args)

        async def pre(data: dict[str, Any], _tool_use_id: str | None, _context: Any) -> dict[str, Any]:
            info = describe(data["tool_name"], data.get("tool_input") or {})
            allow_list = allow_lists.get(info.mcp) if info.mcp is not None else None
            if allow_list is not None and info.tool not in allow_list:
                allowed, reason = False, f'"{info.tool}" is not in the agent\'s allow-list for mcp server "{info.mcp}"'
            else:
                decision = await plan.gate.before(info)
                allowed, reason = decision.allowed, decision.reason
            output: dict[str, Any] = {"hookEventName": "PreToolUse", "permissionDecision": "allow" if allowed else "deny"}
            if not allowed:
                output["permissionDecisionReason"] = denied_message("before_tool_call", reason)
            return {"hookSpecificOutput": output}

        async def post(data: dict[str, Any], _tool_use_id: str | None, _context: Any) -> dict[str, Any]:
            info = describe(data["tool_name"], data.get("tool_input") or {})
            tool_response = data.get("tool_response")
            is_error = isinstance(tool_response, dict) and tool_response.get("isError") is True
            decision = await plan.gate.after(info, _text_of(tool_response), is_error)
            if decision.allowed:
                return {}
            replacement = denied_message("after_tool_call", decision.reason)
            output: dict[str, Any] = {"hookEventName": "PostToolUse"}
            if data["tool_name"].startswith("mcp__"):
                output["updatedMCPToolOutput"] = {"content": [{"type": "text", "text": replacement}]}
            else:
                output["updatedToolOutput"] = replacement
            return {"hookSpecificOutput": output}

        async def post_failure(data: dict[str, Any], _tool_use_id: str | None, _context: Any) -> dict[str, Any]:
            info = describe(data["tool_name"], data.get("tool_input") or {})
            decision = await plan.gate.after(info, data.get("error") or "", True)
            if decision.allowed:
                return {}
            output = {"hookEventName": "PostToolUseFailure", "additionalContext": denied_message("after_tool_call", decision.reason)}
            return {"hookSpecificOutput": output}

        async def deny_unasked(tool_name: str, _input: dict[str, Any], _context: Any) -> PermissionResultDeny:
            # Anything a hook did not allow fails closed.
            return PermissionResultDeny(message=f"{tool_name} was not allowed by the agent's guards")

        mcp_servers: dict[str, Any] = {}
        if plan.tools:
            mcp_servers[TOOLS_SERVER] = create_sdk_mcp_server(TOOLS_SERVER, tools=[_sdk_tool(t) for t in plan.tools])
        for server in plan.mcp:
            if server.transport == "stdio":
                mcp_servers[server.name] = {"type": "stdio", "command": server.command, "args": server.args, "env": server.env}
            else:
                mcp_servers[server.name] = {"type": "http", "url": server.url, "headers": server.headers}

        plugin_dir: str | None = None
        if plan.skills:
            plugin_dir = tempfile.mkdtemp(prefix="agentspec-claude-plugin-")
            manifest = Path(plugin_dir, ".claude-plugin", "plugin.json")
            manifest.parent.mkdir(parents=True)
            manifest.write_text(json.dumps({"name": "agentspec-skills", "version": "0.1.0", "description": f"Skills of agent {plan.agent.name}"}))
            materialize_skills(plan.skills, Path(plugin_dir, "skills"))

        fields: dict[str, Any] = {
            "system_prompt": plan.prompt,
            "model": choice.model,
            "tools": self._builtin_tools,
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
        if plan.model is not None and plan.model.reasoning is not None:
            fields["effort"] = plan.model.reasoning
        if self._cwd is not None:
            fields["cwd"] = self._cwd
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
                    raise BindingError(f'mcp server "{server.name}" did not connect ({state}{": " + st["error"] if st and st.get("error") else ""})')
                published = [t["name"] for t in st.get("tools") or []]
                missing = [t for t in server.tools or [] if t not in published]
                if missing:
                    raise BindingError(f'mcp server "{server.name}" does not publish {", ".join(missing)}')
            return


__all__ = ["CAPABILITIES", "DEFAULT_MODELS", "HARNESS", "TOOLS_SERVER", "ClaudeAgentSdkAdapter", "mcp_tool_name"]
