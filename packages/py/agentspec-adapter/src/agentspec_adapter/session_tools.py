"""Builds a session's bound tools: function-tool invokers, remote-agent calls, and sub-agent delegation."""

from __future__ import annotations

import inspect
import json
import os
from typing import TYPE_CHECKING, Any

from agentspec import url_host

from .adapter import BoundTool, ToolContext
from .handlers import SessionParent
from .preflight import Needs, exposed_to, fill_remote_secrets
from .remote import connect_remote
from .types import RemoteSpec, ResolvedAgent
from .workspace import WorkspaceGuard

if TYPE_CHECKING:
    from .runtime import Agent, AgentOptions


def to_text(value: Any) -> str:
    """Text a tool result is sent to the model as."""
    if isinstance(value, str):
        return value
    if value is None:
        return ""
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


async def _maybe_await(value: Any) -> Any:
    return await value if inspect.isawaitable(value) else value


def build_tools(
    agent: ResolvedAgent,
    definition: ResolvedAgent,
    session_id: str,
    params: dict[str, Any],
    workspace: WorkspaceGuard,
    disabled: dict[str, str],
    options: AgentOptions,
    sub_agents: dict[str, Agent],
) -> list[BoundTool]:
    bound: list[BoundTool] = []
    needs = Needs(options.secrets, options.environment, options.tool_secrets)
    for tool in definition.tools:
        if (tool.part if tool.kind == "function" else f"tools.{tool.name}") in disabled:
            continue
        if tool.kind == "function":
            impl = options.tools[tool.name]
            secrets, environment = exposed_to(agent, tool.part, needs)
            context = ToolContext(session_id, agent.name, params, secrets, environment)

            async def invoke(args: dict[str, Any], impl: Any = impl, context: ToolContext = context) -> str:
                return to_text(await _maybe_await(impl(args, context)))

            bound.append(BoundTool(tool.name, tool.description, tool.parameters, "function", invoke))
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
                    return (await connection.send(str(args.get("prompt", "")))).text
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
            return (result.text or "") if result.status == "ok" else f"[sub-agent {name}: {result.reason}]"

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
