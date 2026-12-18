"""What one session of an agent is built from: its prompt, what a caller adds, and its own tools (function, sub-agent
and remote agent tools, bound under the session's limits and workspace)."""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from crewcompose import LimitCap

from .adapter import UNSET, BoundTool, SubAgentPlan
from .agent_options import AgentOptions
from .extensions import ExtensionApplier
from .handlers import SessionParent
from .limits import SessionMeter
from .media import Part, TextPart
from .output import json_text
from .preflight import Needs, exposed_to, fill_remote_secrets
from .tools import ToolBinding, bind_tools
from .types import RemoteSpec, ResolvedAgent, WorkspaceSpec
from .workspace import WorkspaceGuard

if TYPE_CHECKING:
    from .runtime import Agent


@dataclass(slots=True)
class SessionExtras:
    """What a caller adds to a session beyond its params: see `Agent.plan`."""

    prompt_append: str | None = None
    tools: list[BoundTool] | None = None
    subagents: list[SubAgentPlan] | None = None
    parent: SessionParent | None = None
    limits: dict[LimitCap, float] | None = None
    workspace_root: str | None = None
    boundaries: list[WorkspaceSpec] | None = None
    cwd: str | None = None
    inherited_cwd: str | None = None


def agent_prompt(
    definition: ResolvedAgent, params: dict[str, Any], options: AgentOptions, appliers: dict[str, ExtensionApplier]
) -> str:
    """The session's prompt: the agent's own, rendered with its params, then what each extension block adds."""
    render = options.render_prompt
    parts = [render(definition.prompt, params) if render else definition.prompt]
    for ext in definition.extensions:
        for key, block in ext.blocks.items():
            applier = appliers.get(key)
            if applier is None or key in options.ignore_extensions:
                continue
            effect = applier(block, params)
            if effect.prompt:
                parts.append(effect.prompt)
    return "\n\n".join(parts)


def needs_of(options: AgentOptions) -> Needs:
    """What pre-flight and placeholder filling resolve secrets and environment values with."""
    return Needs(
        options.secrets,
        options.environment,
        options.tool_secrets,
        frozenset(f"tools.{name}" for name in options.doubles),
    )


def agent_tools(
    root: ResolvedAgent,
    definition: ResolvedAgent,
    options: AgentOptions,
    sub_agents: dict[str, Agent],
    session_id: str,
    params: dict[str, Any],
    meter: SessionMeter,
    workspace: WorkspaceGuard,
    disabled: dict[str, str],
    needs: Needs,
) -> list[BoundTool]:
    """The agent's own tools for one session (`definition` is the session's view of `root`).

    `needs` fills remote agents' placeholders (its secret resolver tracks what it filled, so the
    session keeps those values out of what it stores) and decides what each function tool may see.
    A part an optional missing secret `disabled` is left out; a remote agent outside the
    workspace's network allow-list is answered with why instead.
    """
    enabled = [t for t in definition.tools if (t.part if t.kind == "function" else f"tools.{t.name}") not in disabled]
    remotes: dict[str, RemoteSpec] = {}
    blocked: dict[str, str] = {}
    for tool in enabled:
        if tool.kind != "remote" or tool.name in options.doubles:
            continue
        spec = fill_remote_secrets(
            tool.remote, needs.secrets, f'remote agent tool "{tool.name}"', needs.environment, root.environment
        )
        remotes[tool.name] = spec
        endpoint = spec.card or spec.url
        if workspace.boundaries and endpoint is not None and not workspace.allows_url(endpoint):
            blocked[tool.name] = f"[remote agent {tool.name}: workspace: {endpoint} is not on the network allow-list]"

    async def run_sub_agent(name: str, prompt: str, sub_params: dict[str, Any]) -> list[Part]:
        # A sub-agent works under its parent's root, never with a wider boundary than the parent's.
        result = await sub_agents[name].run(
            prompt,
            sub_params,
            parent=SessionParent(session_id, name),
            cancelled=meter.cascade,
            workspace_root=workspace.root,
            boundaries=workspace.boundaries,
            inherited_cwd=os.path.relpath(workspace.cwd, workspace.root).replace(os.sep, "/"),
        )
        # What a sub-agent spends counts against the calling session too (§7.5).
        if result.counters is not None:
            meter.add_spend(result.counters)
        if result.status != "ok":
            return [TextPart(f"[sub-agent {name}: {result.reason}]")]
        parts = list(result.parts) if result.parts is not None else [TextPart(result.text or "")]
        if result.output is UNSET:
            return parts
        # A sub-agent's declared output is its tool result, as JSON, with any files it returned.
        return [TextPart(json_text(result.output)), *(p for p in parts if not isinstance(p, TextPart))]

    return bind_tools(
        enabled,
        ToolBinding(
            agent=root.name,
            session_id=session_id,
            params=params,
            io=root.io,
            implementations=options.tools,
            run_sub_agent=run_sub_agent,
            remotes=remotes,
            remote=options.remote,
            fetch_media=options.fetch_media,
            doubles=options.doubles,
            limits=meter,
            exposure=lambda tool: exposed_to(root, tool.part, needs),
            blocked=blocked,
        ),
    )
