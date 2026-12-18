"""Bind an agent's tools for one session: function tools (and their eval doubles), remote agent tools, and sub-agent tools."""

from __future__ import annotations

import inspect
import json
import re
from dataclasses import replace
from typing import TYPE_CHECKING, Any

from .adapter import UNSET, BoundTool, ToolContext, ToolImplementation
from .errors import BindingError
from .handlers import SessionParent
from .output import json_text
from .remote import connect_remote
from .types import McpServerSpec, RemoteSpec, ResolvedAgent

if TYPE_CHECKING:
    from .limits import SessionMeter
    from .runtime import Agent, AgentOptions, SecretResolver

_PLACEHOLDER = re.compile(r"\$\{secret:([A-Z][A-Z0-9_]*)\}")


def _fill(value: str, secrets: SecretResolver, where: str) -> str:
    def sub(match: re.Match[str]) -> str:
        secret = secrets(match.group(1))
        if secret is None:
            raise BindingError(f"secret {match.group(1)} (used by {where}) is not available")
        return secret

    return _PLACEHOLDER.sub(sub, value)


def fill_secrets(server: McpServerSpec, secrets: SecretResolver) -> McpServerSpec:
    """A copy of an MCP server spec with its `${secret:NAME}` placeholders filled."""
    where = f'mcp server "{server.name}"'
    if server.transport == "http":
        return replace(
            server,
            url=_fill(server.url or "", secrets, where),
            headers={k: _fill(v, secrets, where) for k, v in server.headers.items()},
        )
    return replace(
        server,
        command=_fill(server.command or "", secrets, where),
        args=[_fill(a, secrets, where) for a in server.args],
        env={k: _fill(v, secrets, where) for k, v in server.env.items()},
    )


def fill_remote_secrets(remote: RemoteSpec, secrets: SecretResolver, where: str) -> RemoteSpec:
    """A copy of a remote agent's spec with its `${secret:NAME}` placeholders filled."""
    return replace(
        remote,
        card=_fill(remote.card, secrets, where) if remote.card is not None else None,
        url=_fill(remote.url, secrets, where) if remote.url is not None else None,
        bearer=_fill(remote.bearer, secrets, where) if remote.bearer is not None else None,
        headers={k: _fill(v, secrets, where) for k, v in remote.headers.items()},
    )


def to_text(value: Any) -> str:
    """Text a tool result is sent to the model as."""
    if isinstance(value, str):
        return value
    if value is None:
        return ""
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


async def _maybe_await(value: Any) -> Any:
    return await value if inspect.isawaitable(value) else value


def bind_tools(
    definition: ResolvedAgent,
    session_id: str,
    params: dict[str, Any],
    *,
    agent_name: str,
    options: AgentOptions,
    sub_agents: dict[str, Agent],
    meter: SessionMeter,
) -> list[BoundTool]:
    """Bind an agent's tools for one session: function tools (or their eval doubles), remote agent tools, and sub-agent tools.

    A wall-clock limit on the session (`meter`) cancels every kind of call, wherever the harness runs it.
    """
    bound: list[BoundTool] = []
    for tool in definition.tools:
        double = options.doubles.get(tool.name)
        if tool.kind == "function" or double is not None:
            impl = double if double is not None else options.tools[tool.name]

            async def invoke(args: dict[str, Any], impl: ToolImplementation = impl) -> str:
                return to_text(await meter.cancellable(_maybe_await(impl(args, ToolContext(session_id, agent_name, params)))))

            if tool.kind == "function":
                bound.append(BoundTool(tool.name, tool.description, tool.parameters, "function", invoke, tool.mcp))
            else:
                task = {
                    "type": "object",
                    "properties": {"prompt": {"type": "string", "description": "The task."}},
                    "required": ["prompt"],
                }
                bound.append(BoundTool(tool.name, tool.description, task, "agent", invoke))
            continue
        if tool.kind == "remote":
            spec = fill_remote_secrets(tool.remote, options.secrets, f'remote agent tool "{tool.name}"')

            async def call_remote(args: dict[str, Any], spec: RemoteSpec = spec) -> str:
                # Each call is a fresh conversation with the remote agent, like a sub-agent tool.
                connection = await connect_remote(spec, options.remote)
                try:
                    reply = await meter.cancellable(connection.send(str(args.get("prompt", ""))))
                    return json_text(reply.output) if reply.output is not UNSET else reply.text
                finally:
                    await connection.close()

            parameters = {
                "type": "object",
                "properties": {"prompt": {"type": "string", "description": "The task for the remote agent."}},
                "required": ["prompt"],
            }
            bound.append(BoundTool(tool.name, tool.description, parameters, "agent", call_remote))
            continue
        sub = sub_agents[tool.name]
        properties: dict[str, Any] = {"prompt": {"type": "string", "description": "The task for the sub-agent."}}
        if tool.agent.params:
            properties["params"] = {"type": "object", "properties": tool.agent.params}

        async def run_sub(args: dict[str, Any], sub: Agent = sub, name: str = tool.name) -> str:
            result = await sub.run(
                str(args.get("prompt", "")),
                args.get("params") or {},
                parent=SessionParent(session_id, name),
                cancelled=meter.cancelled,
            )
            # What a sub-agent spends counts against the calling session too (§7.5).
            if result.counters is not None:
                meter.add_spend(result.counters)
            if result.status != "ok":
                return f"[sub-agent {name}: {result.reason}]"
            # A sub-agent's declared output is its tool result, as JSON.
            return json_text(result.output) if result.output is not UNSET else result.text or ""

        bound.append(
            BoundTool(
                tool.name,
                tool.description,
                {"type": "object", "properties": properties, "required": ["prompt"]},
                "agent",
                run_sub,
            )
        )
    return bound
