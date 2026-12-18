"""The shared runtime: bind an agent to a harness adapter and run sessions through the agent/v1 events."""

from __future__ import annotations

import copy
import inspect
import json
import os
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from typing import Any, Literal

from jsonschema import Draft202012Validator

from agentspec import Lock, RegistryResolver, url_host

from .adapter import (
    BoundTool,
    GateDecision,
    HarnessAdapter,
    HarnessSession,
    HarnessTurn,
    PlanWorkspace,
    SessionPlan,
    SubAgentPlan,
    TokenUsage,
    ToolCallInfo,
    ToolContext,
    ToolImplementation,
)
from .capabilities import unsupported_issues, workspace_notices
from .errors import BindingError, ParamsError, SessionDeniedError, UnsupportedFeatureError, UnsupportedIssue
from .extensions import DEFAULT_EXTENSION_APPLIERS, ExtensionApplier
from .handlers import HandlerRegistry, SessionInfo, SessionParent
from .instrumentation import (
    Instrumentation,
    InstrumentedTarget,
    agent_blocks,
    bind_instrumentation,
    compose_observers,
    resolve_instrumentation,
)
from .load import AUTO, load_agent
from .policy import Approver, Decision, HookFailure, Policy, PolicyObserver, RuntimeVerdict
from .preflight import (
    EnvironmentResolver,
    Needs,
    SecretResolver,
    assert_preflight,
    exposed_to,
    fill_remote_secrets,
    fill_server,
)
from .remote import RemoteOptions, connect_remote
from .session_agent import agent_for_session
from .types import RemoteSpec, ResolvedAgent, WorkspaceSpec
from .workspace import CallTargets, ToolArguments, WorkspaceGuard, arguments_of


@dataclass(frozen=True, slots=True)
class TurnResult:
    #: `ok`; `denied` when a before_turn guard denied the input; `withheld` when a before_response guard withheld the response.
    status: Literal["ok", "denied", "withheld"]
    text: str | None = None
    event: str | None = None
    reason: str | None = None
    #: True once an after_turn guard has denied: no further turns run.
    ended: bool = False
    #: What the turn cost, when the harness reports it (`ok` turns only).
    cost_usd: float | None = None
    #: The model and tokens the turn used, when the harness reports them (`ok` turns only).
    usage: TokenUsage | None = None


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
    """Reports a session's tool calls to its policy.

    The workspace guard runs first, as a runtime layer: it reads the call's path and URL
    arguments (from a function tool's `format: path` and `format: uri` parameters, or the
    harness's description of a built-in) and its denial is final.
    """

    policy: Policy
    workspace: WorkspaceGuard
    own: dict[str, ToolArguments]
    builtins: dict[str, ToolArguments]

    def _describe(self, call: ToolCallInfo) -> ToolArguments | None:
        return (self.own.get(call.tool) if call.mcp is None else None) or self.builtins.get(call.harness_name) or self.builtins.get(call.tool)

    def _subject(self, call: ToolCallInfo, targets: CallTargets) -> dict[str, Any]:
        hosts = [h[0] for h in (url_host(u) for u in targets.urls) if h is not None]
        return {"tool": call.tool, "mcp": call.mcp, "paths": [(p.path, p.access) for p in targets.paths if not p.outside], "hosts": hosts}

    async def before(self, call: ToolCallInfo) -> GateDecision:
        described = self._describe(call)
        targets = self.workspace.targets(call.args, described)
        runtime = RuntimeVerdict("workspace", self.workspace.check(call.tool, targets, described))
        d = await self.policy.evaluate("before_tool_call", {"args": call.args}, runtime=runtime, **self._subject(call, targets))
        return GateDecision(True) if d.verdict == "allow" else GateDecision(False, d.reason or "denied")

    async def after(self, call: ToolCallInfo, result: str, is_error: bool) -> GateDecision:
        targets = self.workspace.targets(call.args, self._describe(call))
        d = await self.policy.evaluate("after_tool_call", {"args": call.args, "result": result, "is_error": is_error}, **self._subject(call, targets))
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
    #: Supplies declared environment values (`${env:NAME}`, agent/v1 §10.2). Defaults to environment variables, then the declared default.
    environment: EnvironmentResolver = os.environ.get
    #: The secrets each function-tool binding needs, by tool name: the tool registry's half of agent/v1 §10.1.
    tool_secrets: dict[str, list[str]] = field(default_factory=dict)
    #: The root a declared workspace is relative to (a worktree, a temp dir). Default the process's working directory.
    workspace_root: str | None = None
    #: Extension block appliers by block key, merged over the built-in `persona` and `emoji` ones.
    extensions: dict[str, ExtensionApplier] = field(default_factory=dict)
    #: Extension blocks the host deliberately ignores. Any other block without an applier is an error.
    ignore_extensions: list[str] = field(default_factory=list)
    #: Render the prompt further with the session's params, after its `{{params...}}` templates are filled (SPEC.md §5.2).
    render_prompt: Callable[[str, dict[str, Any]], str] | None = None
    on_hook_error: Callable[[HookFailure], None] | None = None
    #: How remote agents (`type: agent` tools with `remote:`) are reached: an HTTP client, an MCP client.
    remote: RemoteOptions | None = None
    #: Sees every event the agent's sessions evaluate (and its sub-agents'), with each guard's verdict and each hook run.
    observe: PolicyObserver | None = None
    #: Telemetry and run tracking for every session, already resolved (see `create_agent`).
    instrumentation: list[Instrumentation] = field(default_factory=list)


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
    remote: RemoteOptions | None = None,
    observe: PolicyObserver | None = None,
    instrumentation: list[Instrumentation] | Literal[False] | None = None,
    environment: EnvironmentResolver | None = None,
    tool_secrets: dict[str, list[str]] | None = None,
    workspace_root: str | os.PathLike[str] | None = None,
) -> Agent:
    """Load (if given a path), validate and bind an agent to a harness.

    Fails before any session starts if the file is invalid, a handler, tool implementation or secret
    is missing, or the harness cannot carry a part the agent uses.

    `instrumentation` is telemetry and run tracking for every session. By default `agentspec_otel`
    is attached when an OTLP endpoint is configured and `agentspec_mlops` when the file has an
    `mlops` block (see `default_instrumentation`); `False` turns both off.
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
        remote=remote,
        observe=observe,
        environment=environment or os.environ.get,
        tool_secrets=tool_secrets or {},
        workspace_root=os.fspath(workspace_root) if workspace_root is not None else None,
    )
    definition = (
        source
        if isinstance(source, ResolvedAgent)
        else load_agent(source, registry=registry, handlers=options.handlers.catalog(), lock=lock)
    )
    options.instrumentation = resolve_instrumentation(instrumentation, agent_blocks(definition))
    return Agent.bind(definition, options)


class Agent:
    """An agent bound to a harness. Start sessions with `start_session`."""

    def __init__(
        self,
        definition: ResolvedAgent,
        options: AgentOptions,
        sub_agents: dict[str, Agent],
        appliers: dict[str, ExtensionApplier],
        observe: PolicyObserver | None = None,
        notices: list[UnsupportedIssue] | None = None,
    ) -> None:
        self.definition = definition
        self.adapter = options.adapter
        #: What the operator should know: workspace parts a `best_effort` workspace leaves unenforced, and parts an optional secret disabled.
        self.notices = notices or []
        self._options = options
        self._sub_agents = sub_agents
        self._appliers = appliers
        self._observe = observe

    @classmethod
    def bind(cls, definition: ResolvedAgent, options: AgentOptions) -> Agent:
        appliers = {**DEFAULT_EXTENSION_APPLIERS, **options.extensions}
        issues = [
            UnsupportedIssue(
                "extensions",
                f"/{key}",
                f'no applier for the "{key}" block of {ext.ref}; register one or list it in ignore_extensions',
            )
            for ext in definition.extensions
            for key in ext.blocks
            if key not in appliers and key not in options.ignore_extensions
        ]
        # A workspace the harness cannot enforce is refused here too, whatever the adapter's own prepare checks.
        issues.extend(i for i in unsupported_issues(definition, options.adapter.capabilities) if i.part.startswith("workspace."))
        if issues:
            raise UnsupportedFeatureError(options.adapter.id, issues)
        missing = [t.name for t in definition.tools if t.kind == "function" and t.name not in options.tools]
        if missing:
            raise BindingError(f"no implementation for tool{'s' if len(missing) > 1 else ''} {', '.join(repr(m) for m in missing)}")
        # Pre-flight: every required secret and environment value now, all missing ones at once. Sessions fill their own copies.
        checked = assert_preflight(definition, _needs(options))
        options.adapter.prepare(definition)
        target = InstrumentedTarget(
            kind="agent",
            name=definition.name,
            secrets=options.secrets,
            blocks={k: v for ext in definition.extensions for k, v in ext.blocks.items()},
            version=definition.version,
            agent=definition,
            lock=definition.lock,
        )
        instrumented = bind_instrumentation(options.instrumentation, target)
        sub_agents = {t.name: cls.bind(t.agent, options) for t in definition.tools if t.kind == "agent"}
        notices = [
            *workspace_notices(definition, options.adapter.capabilities),
            *(UnsupportedIssue(part, "/" + part.replace(".", "/", 1), f"disabled: {reason}") for part, reason in checked.disabled.items()),
        ]
        return cls(
            definition, options, sub_agents, appliers, observe=compose_observers(options.observe, instrumented), notices=notices
        )

    async def start_session(
        self,
        params: dict[str, Any] | None = None,
        session_id: str | None = None,
        *,
        prompt_append: str | None = None,
        tools: list[BoundTool] | None = None,
        subagents: list[SubAgentPlan] | None = None,
        parent: SessionParent | None = None,
        workspace_root: str | None = None,
        boundaries: list[WorkspaceSpec] | None = None,
        cwd: str | None = None,
        inherited_cwd: str | None = None,
    ) -> AgentSession:
        """Validate params, run `on_session_start`, then open the harness session.

        The keyword arguments are what a crew adds to a member's session (see `plan`).
        """
        plan = self.plan(
            params,
            session_id,
            prompt_append=prompt_append,
            tools=tools,
            subagents=subagents,
            parent=parent,
            workspace_root=workspace_root,
            boundaries=boundaries,
            cwd=cwd,
            inherited_cwd=inherited_cwd,
        )
        start = await plan.policy.evaluate("on_session_start", {"params": plan.params})
        if start.verdict == "deny":
            raise SessionDeniedError("on_session_start", start.reason)
        harness = await self.adapter.create_session(plan)
        return AgentSession(plan.session_id, plan.policy, harness)

    def plan(
        self,
        params: dict[str, Any] | None = None,
        session_id: str | None = None,
        *,
        prompt_append: str | None = None,
        tools: list[BoundTool] | None = None,
        subagents: list[SubAgentPlan] | None = None,
        parent: SessionParent | None = None,
        workspace_root: str | None = None,
        boundaries: list[WorkspaceSpec] | None = None,
        cwd: str | None = None,
        inherited_cwd: str | None = None,
    ) -> SessionPlan:
        """The session plan a harness would be given, without running any event or opening a session.

        A crew uses it to hand a delegate to its lead's harness as a native sub-agent; the caller
        then owns the plan's policy events. `prompt_append` is appended to the prompt (a member's
        `overrides.prompt_append`); `tools` are extra tools, such as a lead's delegate tools, that
        pass through the agent's tool guards like its own; `subagents` are delegates for the
        harness to run as native sub-agents; `parent` is the session or crew run this one is
        started from, for telemetry. `workspace_root` and `boundaries` are where the session's
        workspace is rooted and the boundaries a parent agent or a crew grants on top of the agent's
        own: the effective boundary is their intersection (agent/v1 §6.6). `cwd` is a crew or parent
        override's explicit cwd, relative to `workspace_root`, winning over the agent's own declared
        `workspace.cwd`; `inherited_cwd` is a parent's own effective cwd, a fallback used only when
        this agent declares no `workspace.cwd` of its own (a sub-agent otherwise keeps its own).
        """
        # Pre-flight again, before on_session_start: a secret can go away between bind and session.
        disabled = assert_preflight(self.definition, _needs(self._options)).disabled
        params = validate_params(self.definition, params or {})
        # Templates filled and when: applied once, here: the harness only ever sees this view.
        definition = agent_for_session(self.definition, params, self._options.handlers.catalog())
        session_id = session_id or str(uuid.uuid4())
        own = [self.definition.workspace] if self.definition.workspace is not None else []
        effective_cwd = cwd if cwd is not None else (None if self.definition.workspace is not None else inherited_cwd)
        workspace = WorkspaceGuard(workspace_root or self._options.workspace_root or os.getcwd(), [*own, *(boundaries or [])], effective_cwd)
        bounded = bool(workspace.boundaries)
        policy = Policy(
            definition,
            SessionInfo(session_id, definition.name, params, parent),
            self._options.handlers,
            self._options.approve,
            self._options.on_hook_error,
            observe=self._observe,
        )
        prompt = self._prompt(definition, params)
        bound = [*self._tools(definition, session_id, params, workspace, disabled), *(tools or [])]
        servers = []
        for server in definition.mcp:
            if f"mcp.{server.name}" in disabled or (server.transport == "http" and bounded and not workspace.allows_url(server.url or "")):
                continue
            filled = fill_server(server, _needs(self._options), self.definition.environment)
            servers.append(replace(filled, cwd=workspace.cwd) if filled.transport == "stdio" and bounded else filled)
        return SessionPlan(
            agent=definition,
            session_id=session_id,
            prompt=f"{prompt}\n\n{prompt_append}" if prompt_append else prompt,
            model=definition.model,
            params=params,
            tools=bound,
            mcp=servers,
            skills=definition.skills,
            gate=_Gate(policy, workspace, {t.name: arguments_of(t.parameters) for t in bound}, getattr(self.adapter, "tool_arguments", None) or {}),
            policy=policy,
            subagents=list(subagents or []),
            workspace=PlanWorkspace(workspace.root, workspace.cwd) if bounded else None,
        )

    async def run(
        self,
        text: str,
        params: dict[str, Any] | None = None,
        *,
        parent: SessionParent | None = None,
        workspace_root: str | None = None,
        boundaries: list[WorkspaceSpec] | None = None,
        cwd: str | None = None,
        inherited_cwd: str | None = None,
    ) -> TurnResult:
        """Run one prompt in a fresh session and close it."""
        session = await self.start_session(
            params,
            parent=parent,
            workspace_root=workspace_root,
            boundaries=boundaries,
            cwd=cwd,
            inherited_cwd=inherited_cwd,
        )
        try:
            return await session.turn(text)
        finally:
            await session.close()

    def _prompt(self, definition: ResolvedAgent, params: dict[str, Any]) -> str:
        render = self._options.render_prompt
        parts = [render(definition.prompt, params) if render else definition.prompt]
        for ext in definition.extensions:
            for key, block in ext.blocks.items():
                applier = self._appliers.get(key)
                if applier is None or key in self._options.ignore_extensions:
                    continue
                effect = applier(block, params)
                if effect.prompt:
                    parts.append(effect.prompt)
        return "\n\n".join(parts)

    def _tools(
        self, definition: ResolvedAgent, session_id: str, params: dict[str, Any], workspace: WorkspaceGuard, disabled: dict[str, str]
    ) -> list[BoundTool]:
        bound: list[BoundTool] = []
        needs = _needs(self._options)
        for tool in definition.tools:
            if (tool.part if tool.kind == "function" else f"tools.{tool.name}") in disabled:
                continue
            if tool.kind == "function":
                impl = self._options.tools[tool.name]
                secrets, environment = exposed_to(self.definition, tool.part, needs)
                context = ToolContext(session_id, self.definition.name, params, secrets, environment)

                async def invoke(args: dict[str, Any], impl: ToolImplementation = impl, context: ToolContext = context) -> str:
                    return to_text(await _maybe_await(impl(args, context)))

                bound.append(BoundTool(tool.name, tool.description, tool.parameters, "function", invoke))
                continue
            if tool.kind == "remote":
                spec = fill_remote_secrets(tool.remote, needs.secrets, f'remote agent tool "{tool.name}"', needs.environment, self.definition.environment)
                endpoint = spec.card or spec.url
                blocked = bool(workspace.boundaries) and endpoint is not None and not workspace.allows_url(endpoint)

                async def call_remote(args: dict[str, Any], spec: RemoteSpec = spec, blocked: bool = blocked, name: str = tool.name) -> str:
                    if blocked:
                        target = url_host(spec.card or spec.url or "")
                        return f"[remote agent {name}: workspace: {target[0] if target else spec.card or spec.url} is not on the network allow-list]"
                    # Each call is a fresh conversation with the remote agent, like a sub-agent tool.
                    connection = await connect_remote(spec, self._options.remote)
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
            sub = self._sub_agents[tool.name]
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
        sent = await self._harness.send(text)
        response, cost, usage = (sent.text, sent.cost_usd, sent.usage) if isinstance(sent, HarnessTurn) else (sent, None, None)
        decision = await self.policy.evaluate("before_response", {"input": text, "response": response})
        spent: dict[str, Any] = {}
        if cost is not None:
            spent["cost_usd"] = cost
        if usage is not None:
            spent["usage"] = usage
        after = await self.policy.evaluate(
            "after_turn", {"input": text, "response": response if decision.verdict == "allow" else None, **spent}
        )
        if after.verdict == "deny":
            self._ended = True
        if decision.verdict == "deny":
            return TurnResult(
                "withheld", event="before_response", reason=decision.reason or "withheld", ended=self._ended
            )
        return TurnResult("ok", text=response, ended=self._ended, cost_usd=cost, usage=usage)

    async def dispatch(
        self,
        event: str,
        data: dict[str, Any] | None = None,
        *,
        tool: str | None = None,
        mcp: str | None = None,
        skill: str | None = None,
    ) -> Decision:
        """Fire an extension-defined event. Returns the guards' decision."""
        return await self.policy.evaluate(event, data or {}, tool=tool, mcp=mcp, skill=skill)

    async def close(self) -> None:
        """Close the harness session and run `on_session_end`."""
        if self._closed:
            return
        self._closed = True
        await self._harness.close()
        await self.policy.evaluate("on_session_end", {"reason": "denied" if self._ended else "closed"})


def _needs(options: AgentOptions) -> Needs:
    return Needs(options.secrets, options.environment, options.tool_secrets)
