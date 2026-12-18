"""Bind an agent's tools for one session: function tools (and their eval doubles), remote agent tools, and sub-agent tools."""

from __future__ import annotations

import inspect
import json
import os
from typing import TYPE_CHECKING, Any

from agentspec import url_host

from .adapter import UNSET, BoundTool, ToolContext, ToolImplementation
from .handlers import SessionParent
from .output import json_text
from .preflight import Needs, exposed_to, fill_remote_secrets
from .remote import connect_remote
from .types import RemoteSpec, ResolvedAgent
from .workspace import WorkspaceGuard

if TYPE_CHECKING:
    from .runtime import Agent, AgentOptions

__all__ = ["bind_tools", "fill_remote_secrets", "to_text"]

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
    agent: ResolvedAgent,
    options: AgentOptions,
    sub_agents: dict[str, Agent],
    needs: Needs,
    workspace: WorkspaceGuard,
    disabled: dict[str, str],
) -> list[BoundTool]:
    """Bind an agent's tools for one session: function tools (or their eval doubles), remote agent tools, and sub-agent tools.

    `agent` is the bound definition, whose declared secrets decide what each tool may see (least
    exposure, agent/v1 §10.3); parts an optional missing secret disabled are left out.
    """
    bound: list[BoundTool] = []
    for tool in definition.tools:
        if (tool.part if tool.kind == "function" else f"tools.{tool.name}") in disabled:
            continue
        double = options.doubles.get(tool.name)
        if tool.kind == "function" or double is not None:
            impl = double if double is not None else options.tools[tool.name]
            secrets, environment = exposed_to(agent, tool.part, needs) if tool.kind == "function" else ({}, {})
            context = ToolContext(session_id, agent.name, params, secrets, environment)

            async def invoke(args: dict[str, Any], impl: ToolImplementation = impl, context: ToolContext = context) -> str:
                return to_text(await _maybe_await(impl(args, context)))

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
            spec = fill_remote_secrets(tool.remote, needs.secrets, f'remote agent tool "{tool.name}"', needs.environment, agent.environment)
            endpoint = spec.card or spec.url
            blocked = bool(workspace.boundaries) and endpoint is not None and not workspace.allows_url(endpoint)

            async def call_remote(args: dict[str, Any], spec: RemoteSpec = spec, blocked: bool = blocked, name: str = tool.name) -> str:
                if blocked:
                    target = url_host(spec.card or spec.url or "")
                    return f"[remote agent {name}: workspace: {target[0] if target else spec.card or spec.url} is not on the network allow-list]"
                # Each call is a fresh conversation with the remote agent, like a sub-agent tool.
                connection = await connect_remote(spec, options.remote)
                try:
                    reply = await connection.send(str(args.get("prompt", "")))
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
            # A sub-agent works under its parent's root, never with a wider boundary than the parent's.
            inherited_cwd = os.path.relpath(workspace.cwd, workspace.root).replace(os.sep, "/")
            result = await sub.run(
                str(args.get("prompt", "")),
                args.get("params") or {},
                parent=SessionParent(session_id, name),
                workspace_root=workspace.root,
                boundaries=workspace.boundaries,
                inherited_cwd=inherited_cwd,
            )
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
