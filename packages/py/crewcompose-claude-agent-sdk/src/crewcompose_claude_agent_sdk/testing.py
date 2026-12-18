"""An in-process stand-in for the Claude Code CLI, plugged in as the SDK's Transport, for offline tests.

It answers the SDK's control protocol (initialize, mcp_status), plays a ScriptedModel as the model,
runs the SDK's PreToolUse/PostToolUse hook callbacks, calls in-process (`sdk`) MCP tools through the
SDK and local stdio MCP servers itself, runs `agents` sub-agents through the Agent tool (a scripted
call naming a sub-agent), and records what the model saw: tool result texts, and the media types of
the user message's `image` and `document` blocks and of the MCP images in tool results a PostToolUse
hook left in place.
"""

from __future__ import annotations

import asyncio
import itertools
import json
import os
import re
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

from claude_agent_sdk import ClaudeAgentOptions, Transport

from crewcompose_adapter.conformance import ScriptedModel

from . import ClaudeAgentSdkAdapter
from .media import content_text, response_files

_INIT_PARAMS = {
    "protocolVersion": "2025-06-18",
    "capabilities": {},
    "clientInfo": {"name": "fake-claude", "version": "0"},
}

#: A tool name the fake CLI treats as a genuine execution crash (PostToolUseFailure), not a graceful tool error.
CRASH_TOOL = "__crash__"


class _StdioMcp:
    """A minimal newline-delimited JSON-RPC MCP client for local stdio servers."""

    def __init__(self, process: asyncio.subprocess.Process) -> None:
        self._process = process
        self._ids = itertools.count(1)

    @classmethod
    async def start(cls, config: dict[str, Any]) -> _StdioMcp:
        process = await asyncio.create_subprocess_exec(
            config["command"],
            *config.get("args", []),
            env={**os.environ, **(config.get("env") or {})},
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        return cls(process)

    async def request(self, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        assert self._process.stdin is not None and self._process.stdout is not None
        request_id = next(self._ids)
        self._process.stdin.write(
            (json.dumps({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params or {}}) + "\n").encode()
        )
        await self._process.stdin.drain()
        while True:
            line = await self._process.stdout.readline()
            if not line:
                raise ConnectionError("MCP server closed")
            try:
                message = json.loads(line)
            except json.JSONDecodeError:
                continue
            if message.get("id") == request_id:
                return message

    async def close(self) -> None:
        if self._process.returncode is None:
            self._process.kill()
            await self._process.wait()


class FakeClaudeCode(Transport):
    """A Transport that is the CLI: every instance answers from the same script."""

    def __init__(self, script: ScriptedModel, options: ClaudeAgentOptions) -> None:
        self._script = script
        self._options = options
        self._out: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()
        self._waiting: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self._ids = itertools.count(1)
        self._rpc = itertools.count(1)
        self._lock = asyncio.Lock()
        self._tasks: set[asyncio.Task[None]] = set()
        self._ready = False
        self._hooks: dict[str, list[dict[str, Any]]] = {}
        self._sdk_servers: dict[str, list[str]] = {}
        self._external: dict[str, tuple[_StdioMcp, list[str]]] = {}
        self._agents: dict[str, dict[str, Any]] = {}
        self._session = f"fake-session-{id(self)}"
        #: What the scripted calls of the current turn cost, reported on its result.
        self._cost = 0.0

    async def connect(self) -> None:
        self._ready = True
        if isinstance(self._options.system_prompt, str):
            self._script.saw_system_prompt(self._options.system_prompt)
        for plugin in self._options.plugins or []:
            skills = Path(plugin["path"], "skills")
            if skills.is_dir():
                for entry in skills.iterdir():
                    self._script.saw_skill(entry.name)

    async def write(self, data: str) -> None:
        for line in data.splitlines():
            if not line.strip():
                continue
            message = json.loads(line)
            if message.get("type") == "control_response":
                response = message.get("response") or {}
                future = self._waiting.pop(response.get("request_id"), None)
                if future is not None and not future.done():
                    future.set_result(response.get("response") or {})
                continue
            task = asyncio.create_task(self._handle(message))
            self._tasks.add(task)
            task.add_done_callback(self._tasks.discard)

    async def read_messages(self) -> AsyncIterator[dict[str, Any]]:
        while True:
            message = await self._out.get()
            if message is None:
                return
            yield message

    async def close(self) -> None:
        self._ready = False
        for client, _ in self._external.values():
            await client.close()
        for task in self._tasks:
            task.cancel()
        await self._out.put(None)

    def is_ready(self) -> bool:
        return self._ready

    async def end_input(self) -> None:
        pass

    async def _send(self, message: dict[str, Any]) -> None:
        await self._out.put(message)

    async def _request(self, body: dict[str, Any]) -> dict[str, Any]:
        request_id = f"fake_{next(self._ids)}"
        future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._waiting[request_id] = future
        await self._send({"type": "control_request", "request_id": request_id, "request": body})
        return await future

    async def _mcp(self, server: str, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        response = await self._request(
            {
                "subtype": "mcp_message",
                "server_name": server,
                "message": {"jsonrpc": "2.0", "id": next(self._rpc), "method": method, "params": params or {}},
            }
        )
        return response.get("mcp_response") or {}

    async def _handle(self, message: dict[str, Any]) -> None:
        async with self._lock:
            if message.get("type") == "control_request":
                body = message["request"]
                response: dict[str, Any] = {}
                if body.get("subtype") == "initialize":
                    await self._setup(body)
                    response = {
                        "commands": [],
                        "agents": [],
                        "output_style": "default",
                        "available_output_styles": ["default"],
                        "models": [],
                        "account": {},
                    }
                elif body.get("subtype") == "mcp_status":
                    servers = [
                        *((name, tools) for name, tools in self._sdk_servers.items()),
                        *((name, tools) for name, (_, tools) in self._external.items()),
                    ]
                    response = {
                        "mcpServers": [
                            {"name": name, "status": "connected", "tools": [{"name": t} for t in tools]}
                            for name, tools in servers
                        ]
                    }
                await self._send(
                    {
                        "type": "control_response",
                        "response": {"subtype": "success", "request_id": message["request_id"], "response": response},
                    }
                )
            elif message.get("type") == "user":
                await self._turn((message.get("message") or {}).get("content"))

    async def _setup(self, body: dict[str, Any]) -> None:
        self._hooks = body.get("hooks") or {}
        self._agents = body.get("agents") or {}
        for name, config in (self._options.mcp_servers or {}).items():
            if config.get("type") == "sdk":
                await self._mcp(name, "initialize", _INIT_PARAMS)
                listed = await self._mcp(name, "tools/list")
                self._sdk_servers[name] = [t["name"] for t in (listed.get("result") or {}).get("tools", [])]
            elif config.get("type", "stdio") == "stdio":
                client = await _StdioMcp.start(config)
                await client.request("initialize", _INIT_PARAMS)
                listed = await client.request("tools/list")
                self._external[name] = (client, [t["name"] for t in (listed.get("result") or {}).get("tools", [])])

    async def _run_hooks(
        self, event: str, tool_name: str, extra: dict[str, Any], tool_use_id: str
    ) -> list[dict[str, Any]]:
        outputs = []
        for matcher in self._hooks.get(event, []):
            if matcher.get("matcher") and not re.fullmatch(f"(?:{matcher['matcher']})", tool_name):
                continue
            for callback_id in matcher.get("hookCallbackIds", []):
                payload = {
                    "hook_event_name": event,
                    "session_id": self._session,
                    "tool_name": tool_name,
                    "tool_use_id": tool_use_id,
                    **extra,
                }
                outputs.append(
                    await self._request(
                        {
                            "subtype": "hook_callback",
                            "callback_id": callback_id,
                            "tool_use_id": tool_use_id,
                            "input": payload,
                        }
                    )
                )
        return outputs

    async def _call_tool(self, name: str, args: dict[str, Any]) -> tuple[list[Any], bool]:
        match = re.fullmatch(r"mcp__(.+?)__(.+)", name)
        if match:
            server, tool = match.groups()
            if tool in self._sdk_servers.get(server, []):
                response = await self._mcp(server, "tools/call", {"name": tool, "arguments": args})
                result = response.get("result") or {}
                return result.get("content") or [{"type": "text", "text": json.dumps(response.get("error"))}], bool(
                    result.get("isError") or response.get("error")
                )
            if server in self._external and tool in self._external[server][1]:
                response = await self._external[server][0].request("tools/call", {"name": tool, "arguments": args})
                result = response.get("result") or {}
                return result.get("content") or [], bool(result.get("isError"))
        return [
            {"type": "text", "text": f"<tool_use_error>Error: No such tool available: {name}</tool_use_error>"}
        ], True

    def _all_tools(self) -> list[str]:
        return [
            *(f"mcp__{server}__{t}" for server, tools in self._sdk_servers.items() for t in tools),
            *(f"mcp__{server}__{t}" for server, (_, tools) in self._external.items() for t in tools),
        ]

    def _harness_name(self, name: str, mcp: str | None, allowed: list[str] | None) -> str:
        if mcp is not None:
            return f"mcp__{mcp}__{name}"
        if allowed is not None:
            return next((t for t in allowed if t.endswith(f"__{name}")), name)
        if name in self._agents and not any(t.endswith(f"__{name}") for t in self._all_tools()):
            return "Agent"
        server = next((s for s, tools in self._sdk_servers.items() if name in tools), None)
        return f"mcp__{server}__{name}" if server else name

    async def _execute(self, call: dict[str, Any], agent: str | None) -> tuple[str, bool]:
        """PreToolUse, the call (an Agent call runs the sub-agent's own loop) and PostToolUse for one call."""
        where = {"agent_id": f"agent-{agent}", "agent_type": agent} if agent is not None else {}
        pre = await self._run_hooks("PreToolUse", call["name"], {"tool_input": call["input"], **where}, call["id"])
        denied = next(
            (
                o.get("hookSpecificOutput")
                for o in pre
                if (o.get("hookSpecificOutput") or {}).get("permissionDecision") == "deny"
            ),
            None,
        )
        if denied:
            return denied.get("permissionDecisionReason", "denied"), True
        if call["name"] == CRASH_TOOL:
            message = call["input"].get("message") if isinstance(call["input"].get("message"), str) else "tool crashed"
            post = await self._run_hooks(
                "PostToolUseFailure", call["name"], {"tool_input": call["input"], "error": message, **where}, call["id"]
            )
            text = message
            for output in post:
                context = (output.get("hookSpecificOutput") or {}).get("additionalContext")
                if isinstance(context, str):
                    text = f"{text}\n{context}"
            return text, True
        if call["name"] == "Agent" and str(call["input"].get("subagent_type")) in self._agents:
            blocks: list[Any] = [{"type": "text", "text": await self._loop(str(call["input"]["subagent_type"]))}]
            is_error = False
        else:
            blocks, is_error = await self._call_tool(call["name"], call["input"])
        text = content_text(blocks)
        shown = blocks
        post = await self._run_hooks(
            "PostToolUse",
            call["name"],
            {"tool_input": call["input"], "tool_response": {"content": blocks, "isError": is_error}, **where},
            call["id"],
        )
        for output in post:
            specific = output.get("hookSpecificOutput") or {}
            replaced = specific.get("updatedMCPToolOutput", specific.get("updatedToolOutput"))
            if replaced is not None:
                shown = replaced.get("content") or [] if isinstance(replaced, dict) else []
                text = content_text(replaced.get("content") if isinstance(replaced, dict) else replaced)
        # Claude Code shows the model the images left in an MCP result.
        for file in response_files(shown):
            if file.media_type.startswith("image/"):
                self._script.saw_media(file.media_type)
        return text, is_error

    async def _loop(self, agent: str | None) -> str:
        """The model/tool loop of the main thread or of one sub-agent; returns the final text."""
        base = {"session_id": self._session, "parent_tool_use_id": None}
        allowed = (self._agents[agent].get("tools") or []) if agent is not None else None
        if agent is not None:
            self._script.saw_system_prompt(self._agents[agent].get("prompt") or "")
        for _ in range(25):
            step = self._script.next()
            if step.usage is not None:
                self._cost += step.usage.cost_usd or 0
            if not step.tool_calls:
                return step.text or ""
            calls = []
            for c in step.tool_calls:
                name = self._harness_name(c.name, c.mcp, allowed)
                tool_input = (
                    {
                        "description": f"Delegate to {c.name}",
                        "prompt": str(c.args.get("prompt", "")),
                        "subagent_type": c.name,
                    }
                    if name == "Agent"
                    else c.args
                )
                calls.append({"id": self._script.id(), "name": name, "input": tool_input})
            if agent is None:
                content = [{"type": "tool_use", "id": c["id"], "name": c["name"], "input": c["input"]} for c in calls]
                await self._send(
                    {"type": "assistant", **base, "message": {"role": "assistant", "model": "fake", "content": content}}
                )
            results = []
            for call in calls:
                text, is_error = await self._execute(call, agent)
                self._script.saw_tool_result(text)
                results.append(
                    {"type": "tool_result", "tool_use_id": call["id"], "content": text, "is_error": is_error}
                )
            if agent is None:
                await self._send({"type": "user", **base, "message": {"role": "user", "content": results}})
        raise _TooManyTurns()

    async def _turn(self, content: Any) -> None:
        base = {"session_id": self._session, "parent_tool_use_id": None}
        self._cost = 0.0
        for block in content if isinstance(content, list) else []:
            if block.get("type") in ("image", "document") and isinstance(block.get("source"), dict):
                self._script.saw_media(str(block["source"].get("media_type")))
        await self._send(
            {
                "type": "system",
                "subtype": "init",
                "session_id": self._session,
                "tools": self._all_tools(),
                "mcp_servers": [],
                "model": "fake",
            }
        )
        try:
            text = await self._loop(None)
        except _TooManyTurns:
            await self._send(
                {
                    "type": "result",
                    "subtype": "error_max_turns",
                    "is_error": True,
                    "errors": ["too many turns"],
                    "num_turns": 25,
                    "duration_ms": 0,
                    "duration_api_ms": 0,
                    "session_id": self._session,
                }
            )
            return
        await self._send(
            {
                "type": "assistant",
                **base,
                "message": {"role": "assistant", "model": "fake", "content": [{"type": "text", "text": text}]},
            }
        )
        await self._send(
            {
                "type": "result",
                "subtype": "success",
                "result": text,
                "is_error": False,
                "num_turns": 1,
                "duration_ms": 0,
                "duration_api_ms": 0,
                "total_cost_usd": self._cost,
                "session_id": self._session,
            }
        )


class _TooManyTurns(Exception):
    pass


def scripted_claude_adapter(script: ScriptedModel, **options: Any) -> ClaudeAgentSdkAdapter:
    """A Claude Agent SDK adapter whose CLI is the fake, answering from the script."""
    return ClaudeAgentSdkAdapter(transport=lambda opts: FakeClaudeCode(script, opts), **options)
