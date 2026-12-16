"""The shared runtime: bind an agent to a harness adapter and run sessions through the agent/v1 events."""

from __future__ import annotations

import copy
import inspect
import json
import os
import re
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from typing import Any, Literal

from jsonschema import Draft202012Validator

from agentspec import Lock, RegistryResolver

from .adapter import (
    BoundTool,
    GateDecision,
    HarnessAdapter,
    HarnessSession,
    SessionPlan,
    ToolCallInfo,
    ToolContext,
    ToolImplementation,
)
from .errors import BindingError, ParamsError, SessionDeniedError, UnsupportedFeatureError, UnsupportedIssue
from .extensions import DEFAULT_EXTENSION_APPLIERS, ExtensionApplier
from .handlers import HandlerRegistry, SessionInfo
from .load import AUTO, load_agent
from .policy import Approver, Decision, HookFailure, Policy
from .types import McpServerSpec, ResolvedAgent

#: Looks up a secret by name; None when the secret is not available.
SecretResolver = Callable[[str], "str | None"]


@dataclass(frozen=True, slots=True)
class TurnResult:
    #: `ok`; `denied` when a before_turn guard denied the input; `withheld` when a before_response guard withheld the response.
    status: Literal["ok", "denied", "withheld"]
    text: str | None = None
    event: str | None = None
    reason: str | None = None
    #: True once an after_turn guard has denied: no further turns run.
    ended: bool = False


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


_PLACEHOLDER = re.compile(r"\$\{secret:([A-Z][A-Z0-9_]*)\}")


def _fill(value: str, secrets: SecretResolver, where: str) -> str:
    def sub(match: re.Match[str]) -> str:
        secret = secrets(match.group(1))
        if secret is None:
            raise BindingError(f"secret {match.group(1)} (used by {where}) is not available")
        return secret

    return _PLACEHOLDER.sub(sub, value)


def _fill_secrets(server: McpServerSpec, secrets: SecretResolver) -> McpServerSpec:
    where = f'mcp server "{server.name}"'
    if server.transport == "http":
        return replace(server, url=_fill(server.url or "", secrets, where), headers={k: _fill(v, secrets, where) for k, v in server.headers.items()})
    return replace(
        server,
        command=_fill(server.command or "", secrets, where),
        args=[_fill(a, secrets, where) for a in server.args],
        env={k: _fill(v, secrets, where) for k, v in server.env.items()},
    )


def validate_params(agent: ResolvedAgent, supplied: dict[str, Any]) -> dict[str, Any]:
    """Validate supplied params, applying defaults. A param without a `default` is required; undeclared params are rejected."""
    problems = [f'unknown param "{key}"' for key in supplied if key not in agent.params]
    params: dict[str, Any] = {}
    for key, schema in agent.params.items():
        if key in supplied:
            params[key] = supplied[key]
        elif "default" in schema:
            params[key] = copy.deepcopy(schema["default"])
        else:
            problems.append(f'param "{key}" is required')
            continue
        for error in Draft202012Validator(schema).iter_errors(params[key]):
            where = "".join(f"/{p}" for p in error.absolute_path)
            problems.append(f'param "{key}"{where}: {error.message}')
    if problems:
        raise ParamsError(problems)
    return params


async def _maybe_await(value: Any) -> Any:
    return await value if inspect.isawaitable(value) else value


@dataclass(slots=True)
class _Gate:
    policy: Policy

    async def before(self, call: ToolCallInfo) -> GateDecision:
        d = await self.policy.evaluate("before_tool_call", {"args": call.args}, tool=call.tool, mcp=call.mcp)
        return GateDecision(True) if d.verdict == "allow" else GateDecision(False, d.reason or "denied")

    async def after(self, call: ToolCallInfo, result: str, is_error: bool) -> GateDecision:
        d = await self.policy.evaluate("after_tool_call", {"args": call.args, "result": result, "is_error": is_error}, tool=call.tool, mcp=call.mcp)
        return GateDecision(True) if d.verdict == "allow" else GateDecision(False, d.reason or "denied")


@dataclass
class AgentOptions:
    #: The harness to run on.
    adapter: HarnessAdapter
    #: Hook and guard handlers. Every handler the agent names must be registered.
    handlers: HandlerRegistry = field(default_factory=HandlerRegistry)
    #: Implementations of the agent's function tools (including tool-set tools), by name.
    tools: dict[str, ToolImplementation] = field(default_factory=dict)
    #: Decides guard `ask` verdicts. Without one, `ask` denies.
    approve: Approver | None = None
    #: Fills `${secret:NAME}` placeholders. Defaults to environment variables.
    secrets: SecretResolver = os.environ.get
    #: Extension block appliers by block key, merged over the built-in `persona` and `emoji` ones.
    extensions: dict[str, ExtensionApplier] = field(default_factory=dict)
    #: Extension blocks the host deliberately ignores. Any other block without an applier is an error.
    ignore_extensions: list[str] = field(default_factory=list)
    #: Render the prompt with the session's params. agent/v1 defines no template syntax, so the default leaves it unchanged.
    render_prompt: Callable[[str, dict[str, Any]], str] | None = None
    on_hook_error: Callable[[HookFailure], None] | None = None


async def create_agent(
    source: str | os.PathLike[str] | ResolvedAgent,
    adapter: HarnessAdapter,
    *,
    handlers: HandlerRegistry | None = None,
    tools: dict[str, ToolImplementation] | None = None,
    approve: Approver | None = None,
    secrets: SecretResolver | None = None,
    extensions: dict[str, ExtensionApplier] | None = None,
    ignore_extensions: list[str] | None = None,
    render_prompt: Callable[[str, dict[str, Any]], str] | None = None,
    on_hook_error: Callable[[HookFailure], None] | None = None,
    registry: RegistryResolver | None = None,
    lock: Lock | bool | str = AUTO,
) -> Agent:
    """Load (if given a path), validate and bind an agent to a harness.

    Fails before any session starts if the file is invalid, a handler, tool implementation or secret
    is missing, or the harness cannot carry a part the agent uses.
    """
    options = AgentOptions(
        adapter=adapter,
        handlers=handlers or HandlerRegistry(),
        tools=tools or {},
        approve=approve,
        secrets=secrets or os.environ.get,
        extensions=extensions or {},
        ignore_extensions=ignore_extensions or [],
        render_prompt=render_prompt,
        on_hook_error=on_hook_error,
    )
    definition = source if isinstance(source, ResolvedAgent) else load_agent(source, registry=registry, handlers=options.handlers.catalog(), lock=lock)
    return Agent.bind(definition, options)


class Agent:
    """An agent bound to a harness. Start sessions with `start_session`."""

    def __init__(self, definition: ResolvedAgent, options: AgentOptions, sub_agents: dict[str, Agent], appliers: dict[str, ExtensionApplier]) -> None:
        self.definition = definition
        self.adapter = options.adapter
        self._options = options
        self._sub_agents = sub_agents
        self._appliers = appliers

    @classmethod
    def bind(cls, definition: ResolvedAgent, options: AgentOptions) -> Agent:
        appliers = {**DEFAULT_EXTENSION_APPLIERS, **options.extensions}
        issues = [
            UnsupportedIssue("extensions", f"/{key}", f'no applier for the "{key}" block of {ext.ref}; register one or list it in ignore_extensions')
            for ext in definition.extensions
            for key in ext.blocks
            if key not in appliers and key not in options.ignore_extensions
        ]
        if issues:
            raise UnsupportedFeatureError(options.adapter.id, issues)
        missing = [t.name for t in definition.tools if t.kind == "function" and t.name not in options.tools]
        if missing:
            raise BindingError(f"no implementation for tool{'s' if len(missing) > 1 else ''} {', '.join(repr(m) for m in missing)}")
        for server in definition.mcp:
            _fill_secrets(server, options.secrets)
        options.adapter.prepare(definition)
        sub_agents = {t.name: cls.bind(t.agent, options) for t in definition.tools if t.kind == "agent"}
        return cls(definition, options, sub_agents, appliers)

    async def start_session(self, params: dict[str, Any] | None = None, session_id: str | None = None) -> AgentSession:
        """Validate params, run `on_session_start`, then open the harness session."""
        params = validate_params(self.definition, params or {})
        session_id = session_id or str(uuid.uuid4())
        policy = Policy(
            self.definition,
            SessionInfo(session_id, self.definition.name, params),
            self._options.handlers,
            self._options.approve,
            self._options.on_hook_error,
        )
        start = await policy.evaluate("on_session_start", {"params": params})
        if start.verdict == "deny":
            raise SessionDeniedError("on_session_start", start.reason)
        plan = SessionPlan(
            agent=self.definition,
            session_id=session_id,
            prompt=self._prompt(params),
            model=self.definition.model,
            params=params,
            tools=self._tools(session_id, params),
            mcp=[_fill_secrets(server, self._options.secrets) for server in self.definition.mcp],
            skills=self.definition.skills,
            gate=_Gate(policy),
            policy=policy,
        )
        harness = await self.adapter.create_session(plan)
        return AgentSession(session_id, policy, harness)

    async def run(self, text: str, params: dict[str, Any] | None = None) -> TurnResult:
        """Run one prompt in a fresh session and close it."""
        session = await self.start_session(params)
        try:
            return await session.turn(text)
        finally:
            await session.close()

    def _prompt(self, params: dict[str, Any]) -> str:
        render = self._options.render_prompt
        parts = [render(self.definition.prompt, params) if render else self.definition.prompt]
        for ext in self.definition.extensions:
            for key, block in ext.blocks.items():
                applier = self._appliers.get(key)
                if applier is None or key in self._options.ignore_extensions:
                    continue
                effect = applier(block, params)
                if effect.prompt:
                    parts.append(effect.prompt)
        return "\n\n".join(parts)

    def _tools(self, session_id: str, params: dict[str, Any]) -> list[BoundTool]:
        bound: list[BoundTool] = []
        for tool in self.definition.tools:
            if tool.kind == "function":
                impl = self._options.tools[tool.name]

                async def invoke(args: dict[str, Any], impl: ToolImplementation = impl) -> str:
                    return to_text(await _maybe_await(impl(args, ToolContext(session_id, self.definition.name, params))))

                bound.append(BoundTool(tool.name, tool.description, tool.parameters, "function", invoke))
                continue
            sub = self._sub_agents[tool.name]
            properties: dict[str, Any] = {"prompt": {"type": "string", "description": "The task for the sub-agent."}}
            if tool.agent.params:
                properties["params"] = {"type": "object", "properties": tool.agent.params}

            async def run_sub(args: dict[str, Any], sub: Agent = sub, name: str = tool.name) -> str:
                result = await sub.run(str(args.get("prompt", "")), args.get("params") or {})
                return (result.text or "") if result.status == "ok" else f"[sub-agent {name}: {result.reason}]"

            bound.append(BoundTool(tool.name, tool.description, {"type": "object", "properties": properties, "required": ["prompt"]}, "agent", run_sub))
        return bound


class AgentSession:
    """One session: turns pass through before_turn, the harness, before_response and after_turn."""

    def __init__(self, session_id: str, policy: Policy, harness: HarnessSession) -> None:
        self.id = session_id
        self.policy = policy
        self._harness = harness
        self._ended = False
        self._closed = False

    @property
    def ended(self) -> bool:
        """True once an after_turn guard has denied: no further turns run."""
        return self._ended

    async def turn(self, text: str) -> TurnResult:
        if self._ended or self._closed:
            raise SessionDeniedError("after_turn", "the session has ended")
        before = await self.policy.evaluate("before_turn", {"input": text})
        if before.verdict == "deny":
            return TurnResult("denied", event="before_turn", reason=before.reason or "denied")
        response = await self._harness.send(text)
        decision = await self.policy.evaluate("before_response", {"input": text, "response": response})
        after = await self.policy.evaluate("after_turn", {"input": text, "response": response if decision.verdict == "allow" else None})
        if after.verdict == "deny":
            self._ended = True
        if decision.verdict == "deny":
            return TurnResult("withheld", event="before_response", reason=decision.reason or "withheld", ended=self._ended)
        return TurnResult("ok", text=response, ended=self._ended)

    async def dispatch(self, event: str, data: dict[str, Any] | None = None, *, tool: str | None = None, mcp: str | None = None, skill: str | None = None) -> Decision:
        """Fire an extension-defined event. Returns the guards' decision."""
        return await self.policy.evaluate(event, data or {}, tool=tool, mcp=mcp, skill=skill)

    async def close(self) -> None:
        """Close the harness session and run `on_session_end`."""
        if self._closed:
            return
        self._closed = True
        await self._harness.close()
        await self.policy.evaluate("on_session_end", {"reason": "denied" if self._ended else "closed"})
