"""Binding an agent's tools for a session, and the gate that reports their calls to its guards and hooks."""

from __future__ import annotations

import inspect
import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal, TypeVar

from crewcompose import url_host

from .adapter import UNSET, BoundTool, GateDecision, ToolCallGate, ToolCallInfo, ToolContext, ToolImplementation
from .errors import MediaError
from .media import (
    MediaFetcher,
    Part,
    PartInfo,
    TextPart,
    check_parts,
    decode_base64,
    fetch_parts,
    file_parts,
    is_parts,
    media_of,
    text_of,
)
from .output import json_text
from .policy import Policy, RuntimeVerdict
from .remote import RemoteOptions, connect_remote
from .types import FunctionToolSpec, IoDirection, IoSpec, JsonSchema, RemoteSpec, ToolSpec
from .workspace import CallTargets, ToolArguments, WorkspaceGuard, arguments_of

if TYPE_CHECKING:
    from .limits import SessionMeter

T = TypeVar("T")


def to_text(value: Any) -> str:
    """Text a tool result is sent to the model as."""
    if isinstance(value, str):
        return value
    if value is None:
        return ""
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def denied_message(event: Literal["before_tool_call", "after_tool_call"], reason: str | None) -> str:
    """The message a model receives in place of a denied call or withheld result."""
    reason = reason or "denied by policy"
    return f"Tool call denied: {reason}" if event == "before_tool_call" else f"Tool result withheld: {reason}"


async def _maybe_await(value: Any) -> Any:
    return await value if inspect.isawaitable(value) else value


@dataclass(slots=True)
class ToolBinding:
    """What a session's tools are bound with."""

    agent: str
    session_id: str
    params: dict[str, Any]
    io: IoSpec
    implementations: dict[str, ToolImplementation]
    #: Run a sub-agent tool in a fresh session: (tool name, prompt, params) -> the answer's parts.
    #: A wall-clock limit on this session should cancel it too (pass the meter's `cascade` to its turn).
    run_sub_agent: Callable[[str, str, dict[str, Any]], Awaitable[list[Part]]]
    #: Remote agent specs with their secrets filled, by tool name.
    remotes: dict[str, RemoteSpec] = field(default_factory=dict)
    remote: RemoteOptions | None = None
    fetch_media: MediaFetcher | None = None
    #: Stand-ins for tools by name, function, agent or remote alike, used instead of the implementation,
    #: sub-agent or remote agent (eval doubles).
    doubles: dict[str, ToolImplementation] = field(default_factory=dict)
    #: The session's limits (§7.5): a wall-clock trip cancels every kind of call, wherever the harness runs it.
    limits: SessionMeter | None = None
    #: The secrets and environment values a function tool may see (least exposure, agent/v1 §10.3).
    exposure: Callable[[FunctionToolSpec], tuple[dict[str, str], dict[str, str]]] | None = None
    #: Remote agent tools the workspace's network allow-list leaves out, by name, with what the model is told instead.
    blocked: dict[str, str] = field(default_factory=dict)


def bound_tool(
    name: str,
    description: str,
    parameters: JsonSchema,
    kind: str,
    run: Callable[[dict[str, Any]], Awaitable[list[Part]]],
    io: IoSpec,
    fetch_media: MediaFetcher | None = None,
    mcp: str | None = None,
) -> BoundTool:
    """A bound tool from what it runs.

    Every file part of its result is checked against the agent's `io.input` (the model reads tool
    results); a refused part makes the call fail, so the model is told rather than silently losing it.
    """
    where = f'tool "{name}" result (io.input)'
    accepts = IoDirection(True, io.input.image, io.input.audio, io.input.video, io.input.file)

    async def invoke_parts(args: dict[str, Any]) -> list[Part]:
        parts = await fetch_parts(await run(args), fetch_media, where)
        problems = check_parts(accepts, parts, where)
        if problems:
            raise MediaError(problems)
        return parts

    async def invoke(args: dict[str, Any]) -> str:
        parts = await invoke_parts(args)
        if file_parts(parts):
            raise MediaError([f'tool "{name}" returned media; this harness must call invoke_parts to carry it'])
        return text_of(parts)

    return BoundTool(name, description, parameters, kind, invoke, mcp, invoke_parts=invoke_parts)


def text_tool(
    name: str, description: str, parameters: JsonSchema, kind: str, invoke: Callable[[dict[str, Any]], Awaitable[str]]
) -> BoundTool:
    """A tool whose result is always text, as a BoundTool."""

    async def invoke_parts(args: dict[str, Any]) -> list[Part]:
        return [TextPart(await invoke(args))]

    return BoundTool(name, description, parameters, kind, invoke, invoke_parts=invoke_parts)


def _as_parts(value: Any) -> list[Part]:
    return list(value) if is_parts(value) else [TextPart(to_text(value))]


def bind_tools(tools: list[ToolSpec], binding: ToolBinding) -> list[BoundTool]:
    """Bind an agent's tools to their implementations: function tools, sub-agents and remote agents."""
    limits = binding.limits

    async def cancellable(work: Awaitable[T]) -> T:
        # A wall-clock limit cancels a call wherever the harness runs it.
        return await (limits.cancellable(work) if limits is not None else work)

    bound: list[BoundTool] = []
    for tool in tools:
        double = binding.doubles.get(tool.name)
        if tool.kind == "function" or double is not None:
            impl = double if double is not None else binding.implementations[tool.name]
            secrets, environment = (
                binding.exposure(tool) if tool.kind == "function" and binding.exposure is not None else ({}, {})
            )
            context = ToolContext(binding.session_id, binding.agent, binding.params, secrets, environment)
            parameters = (
                tool.parameters
                if tool.kind == "function"
                else {
                    "type": "object",
                    "properties": {"prompt": {"type": "string", "description": "The task."}},
                    "required": ["prompt"],
                }
            )

            async def run_function(
                args: dict[str, Any], impl: ToolImplementation = impl, context: ToolContext = context
            ) -> list[Part]:
                return _as_parts(await cancellable(_maybe_await(impl(args, context))))

            kind = "function" if tool.kind == "function" else "agent"
            mcp = tool.mcp if tool.kind == "function" else None
            bound.append(
                bound_tool(
                    tool.name, tool.description, parameters, kind, run_function, binding.io, binding.fetch_media, mcp
                )
            )
        elif tool.kind == "remote":
            spec = binding.remotes[tool.name]

            async def call_remote(
                args: dict[str, Any], spec: RemoteSpec = spec, refused: str | None = binding.blocked.get(tool.name)
            ) -> list[Part]:
                if refused is not None:
                    return [TextPart(refused)]
                # Each call is a fresh conversation with the remote agent, like a sub-agent tool.
                connection = await connect_remote(spec, binding.remote)
                try:
                    reply = await cancellable(connection.send(str(args.get("prompt", ""))))
                    parts = list(reply.parts) if reply.parts is not None else [TextPart(reply.text)]
                    if reply.output is UNSET:
                        return parts
                    # A remote agent's structured output is its tool result, as JSON, with any files it returned.
                    return [TextPart(json_text(reply.output)), *(p for p in parts if not isinstance(p, TextPart))]
                finally:
                    await connection.close()

            parameters = {
                "type": "object",
                "properties": {"prompt": {"type": "string", "description": "The task for the remote agent."}},
                "required": ["prompt"],
            }
            bound.append(
                bound_tool(
                    tool.name, tool.description, parameters, "agent", call_remote, binding.io, binding.fetch_media
                )
            )
        else:
            properties: dict[str, Any] = {"prompt": {"type": "string", "description": "The task for the sub-agent."}}
            if tool.agent.params:
                properties["params"] = {"type": "object", "properties": tool.agent.params}

            async def run_sub(args: dict[str, Any], name: str = tool.name) -> list[Part]:
                return await binding.run_sub_agent(name, str(args.get("prompt", "")), args.get("params") or {})

            parameters = {"type": "object", "properties": properties, "required": ["prompt"]}
            bound.append(
                bound_tool(tool.name, tool.description, parameters, "agent", run_sub, binding.io, binding.fetch_media)
            )
    return bound


def file_arguments(parameters: JsonSchema | None, args: dict[str, Any]) -> list[PartInfo]:
    """The file arguments of a call: top-level properties declared with `contentMediaType` and `contentEncoding: base64`."""
    properties = (parameters or {}).get("properties") or {}
    files: list[PartInfo] = []
    for name, schema in properties.items():
        value = args.get(name)
        if (
            not isinstance(schema, dict)
            or not isinstance(schema.get("contentMediaType"), str)
            or schema.get("contentEncoding") != "base64"
            or not isinstance(value, str)
        ):
            continue
        info: PartInfo = {"type": "file", "media_type": schema["contentMediaType"]}
        decoded = decode_base64(value)
        if decoded is not None:
            info["size"] = len(decoded)
        info["name"] = name
        files.append(info)
    return files


@dataclass(slots=True)
class _Gate:
    """Reports a session's tool calls to its policy.

    The workspace guard runs first, as a runtime layer: it reads the call's path and URL arguments
    (from a function tool's `format: path` and `format: uri` parameters, or the harness's
    description of a built-in) and its denial is final (agent/v1 §6.6).
    """

    policy: Policy
    tools: list[BoundTool]
    limits: SessionMeter | None = None
    workspace: WorkspaceGuard | None = None
    builtins: dict[str, ToolArguments] = field(default_factory=dict)

    def _describe(self, call: ToolCallInfo) -> ToolArguments | None:
        declared = next((t for t in self.tools if t.name == call.tool), None) if call.mcp is None else None
        own = arguments_of(declared.parameters) if declared is not None else None
        return own or self.builtins.get(call.harness_name) or self.builtins.get(call.tool)

    def _targets(self, call: ToolCallInfo) -> CallTargets:
        return (
            self.workspace.targets(call.args, self._describe(call))
            if self.workspace is not None
            else CallTargets([], [])
        )

    @staticmethod
    def _subject(targets: CallTargets) -> dict[str, Any]:
        hosts = [h[0] for h in (url_host(u) for u in targets.urls) if h is not None]
        return {"paths": [(p.path, p.access) for p in targets.paths if not p.outside], "hosts": hosts}

    async def before(self, call: ToolCallInfo) -> GateDecision:
        # Limits come before the agent's guards (§7.5): a refused call never reaches them.
        refused = await self.limits.tool_call() if self.limits is not None else None
        if refused is not None:
            return GateDecision(False, refused)
        declared = next((t for t in self.tools if t.name == call.tool), None) if call.mcp is None else None
        files = file_arguments(declared.parameters if declared is not None else None, call.args)
        data: dict[str, Any] = {"args": call.args, **({"parts": files} if files else {})}
        media = [f["media_type"] for f in files] or None
        targets = self._targets(call)
        verdict = self.workspace.check(call.tool, targets, self._describe(call)) if self.workspace is not None else None
        d = await self.policy.evaluate(
            "before_tool_call",
            data,
            tool=call.tool,
            mcp=call.mcp,
            media=media,
            runtime=RuntimeVerdict("workspace", verdict),
            **self._subject(targets),
        )
        return GateDecision(True) if d.verdict == "allow" else GateDecision(False, d.reason or "denied")

    async def after(
        self, call: ToolCallInfo, result: str, is_error: bool, parts: list[Part] | None = None
    ) -> GateDecision:
        extra, media = media_of(parts or [])
        data = {"args": call.args, "result": result, "is_error": is_error, **extra}
        d = await self.policy.evaluate(
            "after_tool_call", data, tool=call.tool, mcp=call.mcp, media=media, **self._subject(self._targets(call))
        )
        return GateDecision(True) if d.verdict == "allow" else GateDecision(False, d.reason or "denied")


def tool_gate(
    policy: Policy,
    tools: list[BoundTool],
    limits: SessionMeter | None = None,
    workspace: WorkspaceGuard | None = None,
    builtins: dict[str, ToolArguments] | None = None,
) -> ToolCallGate:
    """Report tool calls to the session's guards and hooks, with the file parts each call carries.

    With `limits`, a call past `max_tool_calls` is refused before the guards see it (§7.5). With
    `workspace`, the workspace guard runs first as a runtime layer and its denial is final (§6.6).
    """
    return _Gate(policy, tools, limits, workspace, builtins or {})
