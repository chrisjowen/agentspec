"""The shared runtime: bind an agent to a harness adapter and run sessions through the agent/v1 events."""

from __future__ import annotations

import copy
import os
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Literal

from jsonschema import Draft202012Validator

from agentspec import Lock, RegistryResolver

from .adapter import (
    UNSET,
    BoundTool,
    GateDecision,
    HarnessAdapter,
    HarnessSession,
    SessionPlan,
    SubAgentPlan,
    TokenUsage,
    ToolCallInfo,
    ToolImplementation,
)
from .capabilities import Support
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
from .output import Answer, SessionOutput, answer, harness_turn, produce, session_output
from .policy import Approver, Decision, HookFailure, Policy, PolicyObserver
from .remote import RemoteOptions
from .session_agent import agent_for_session
from .tool_binding import bind_tools, fill_remote_secrets, fill_secrets
from .types import ResolvedAgent
from .ui import UiEvent

#: Looks up a secret by name; None when the secret is not available.
SecretResolver = Callable[[str], "str | None"]

#: `Agent.plan`'s default output: a fresh `session_output()`.
_NEW_OUTPUT: Any = object()


@dataclass(frozen=True, slots=True)
class TurnResult:
    #: `ok`; `denied` when a before_turn guard denied the input; `withheld` when a before_response guard withheld
    #: the response; `invalid` (event `output`, code `output-invalid`) when the answer did not match the declared
    #: output after every retry, so nothing of it is delivered.
    status: Literal["ok", "denied", "withheld", "invalid"]
    text: str | None = None
    event: str | None = None
    reason: str | None = None
    #: True once an after_turn guard has denied: no further turns run.
    ended: bool = False
    #: What the turn cost, when the harness reports it (`ok` and `invalid` turns).
    cost_usd: float | None = None
    #: The model and tokens the turn used, when the harness reports them (`ok` turns only).
    usage: TokenUsage | None = None
    #: The answer's validated value, for an agent that declares an `output` (§5.4): typed JSON, or a ui@1 component tree.
    #: `UNSET` (the default) when the turn has no output at all; `None` is a legitimate JSON `null`.
    output: Any = UNSET
    #: For kind ui: the tree as the `ui` stream event, next to its text fallback.
    ui: UiEvent | None = None
    #: For kind ui: why an `after_ui` guard withheld the tree; `text` carries the fallback instead.
    ui_withheld: str | None = None
    #: `output-invalid` for an `invalid` turn.
    code: str | None = None
    #: For an `invalid` turn: why the last answer did not match the declared output.
    errors: list[str] | None = None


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


@dataclass(slots=True)
class _Gate:
    policy: Policy

    async def before(self, call: ToolCallInfo) -> GateDecision:
        d = await self.policy.evaluate("before_tool_call", {"args": call.args}, tool=call.tool, mcp=call.mcp)
        return GateDecision(True) if d.verdict == "allow" else GateDecision(False, d.reason or "denied")

    async def after(self, call: ToolCallInfo, result: str, is_error: bool) -> GateDecision:
        d = await self.policy.evaluate(
            "after_tool_call", {"args": call.args, "result": result, "is_error": is_error}, tool=call.tool, mcp=call.mcp
        )
        return GateDecision(True) if d.verdict == "allow" else GateDecision(False, d.reason or "denied")


@dataclass
class AgentOptions:
    #: The harness to run on.
    adapter: HarnessAdapter
    #: Hook and guard handlers. Every handler the agent names must be registered.
    handlers: HandlerRegistry = field(default_factory=HandlerRegistry)
    #: Implementations of the agent's function tools (including tool-set tools), by name.
    tools: dict[str, ToolImplementation] = field(default_factory=dict)
    #: Stand-ins for tools by name, function, agent or remote alike, used instead of the implementation,
    #: sub-agent or remote agent (eval doubles). A doubled sub-agent is not bound.
    doubles: dict[str, ToolImplementation] = field(default_factory=dict)
    #: Decides guard `ask` verdicts. Without one, `ask` denies.
    approve: Approver | None = None
    #: Fills `${secret:NAME}` placeholders. Defaults to environment variables.
    secrets: SecretResolver = os.environ.get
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
    doubles: dict[str, ToolImplementation] | None = None,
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
        doubles=doubles or {},
        approve=approve,
        secrets=secrets or os.environ.get,
        extensions=extensions or {},
        ignore_extensions=ignore_extensions or [],
        render_prompt=render_prompt,
        on_hook_error=on_hook_error,
        remote=remote,
        observe=observe,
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
    ) -> None:
        self.definition = definition
        self.adapter = options.adapter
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
        if issues:
            raise UnsupportedFeatureError(options.adapter.id, issues)
        missing = [
            t.name
            for t in definition.tools
            if t.kind == "function" and t.name not in options.tools and t.name not in options.doubles
        ]
        if missing:
            raise BindingError(
                f"no implementation for tool{'s' if len(missing) > 1 else ''} {', '.join(repr(m) for m in missing)}"
            )
        for server in definition.mcp:
            fill_secrets(server, options.secrets)
        for tool in definition.tools:
            if tool.kind == "remote" and tool.name not in options.doubles:
                fill_remote_secrets(tool.remote, options.secrets, f'remote agent tool "{tool.name}"')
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
        sub_agents = {
            t.name: cls.bind(t.agent, options)
            for t in definition.tools
            if t.kind == "agent" and t.name not in options.doubles
        }
        return cls(definition, options, sub_agents, appliers, compose_observers(options.observe, instrumented))

    async def start_session(
        self,
        params: dict[str, Any] | None = None,
        session_id: str | None = None,
        *,
        prompt_append: str | None = None,
        tools: list[BoundTool] | None = None,
        subagents: list[SubAgentPlan] | None = None,
        parent: SessionParent | None = None,
    ) -> AgentSession:
        """Validate params, run `on_session_start`, then open the harness session.

        The keyword arguments are what a crew adds to a member's session (see `plan`).
        """
        output = self.session_output()
        plan = self.plan(
            params, session_id, prompt_append=prompt_append, tools=tools, subagents=subagents, parent=parent, output=output
        )
        start = await plan.policy.evaluate("on_session_start", {"params": plan.params})
        if start.verdict == "deny":
            raise SessionDeniedError("on_session_start", start.reason)
        harness = await self.adapter.create_session(plan)
        return AgentSession(plan.session_id, plan.policy, harness, output)

    def session_output(self, support: Support | None = None) -> SessionOutput | None:
        """How one session of this agent produces its declared output: natively, or by the generated
        `respond` tool. `support` overrides the adapter's own declared capability, for callers that
        must always use the emulated path (a native sub-agent's delegation gate has no channel for
        a native structured value)."""
        spec = self.definition.output
        if spec is None:
            return None
        resolved = support if support is not None else self.adapter.capabilities["output.ui" if spec.kind == "ui" else "output.json"].support
        return session_output(spec, resolved)

    def plan(
        self,
        params: dict[str, Any] | None = None,
        session_id: str | None = None,
        *,
        prompt_append: str | None = None,
        tools: list[BoundTool] | None = None,
        subagents: list[SubAgentPlan] | None = None,
        parent: SessionParent | None = None,
        output: SessionOutput | None = _NEW_OUTPUT,
    ) -> SessionPlan:
        """The session plan a harness would be given, without running any event or opening a session.

        A crew uses it to hand a delegate to its lead's harness as a native sub-agent; the caller
        then owns the plan's policy events. `prompt_append` is appended to the prompt (a member's
        `overrides.prompt_append`); `tools` are extra tools, such as a lead's delegate tools, that
        pass through the agent's tool guards like its own; `subagents` are delegates for the
        harness to run as native sub-agents; `parent` is the session or crew run this one is
        started from, for telemetry. `output` is how the session produces its declared output
        (by default a fresh `session_output()`); its `respond` tool and prompt are added.
        """
        out = self.session_output() if output is _NEW_OUTPUT else output
        params = validate_params(self.definition, params or {})
        # Templates filled and when: applied once, here: the harness only ever sees this view.
        definition = agent_for_session(self.definition, params, self._options.handlers.catalog())
        session_id = session_id or str(uuid.uuid4())
        policy = Policy(
            definition,
            SessionInfo(session_id, definition.name, params, parent),
            self._options.handlers,
            self._options.approve,
            self._options.on_hook_error,
            observe=self._observe,
        )
        prompt = "\n\n".join(p for p in (self._prompt(definition, params), prompt_append, out.prompt if out else None) if p)
        return SessionPlan(
            agent=definition,
            session_id=session_id,
            prompt=prompt,
            model=definition.model,
            params=params,
            tools=[*self._tools(definition, session_id, params), *(tools or []), *([out.tool] if out and out.tool else [])],
            mcp=[fill_secrets(server, self._options.secrets) for server in definition.mcp],
            skills=definition.skills,
            gate=_Gate(policy),
            policy=policy,
            subagents=list(subagents or []),
            output=out.plan if out else None,
        )

    async def run(self, text: str, params: dict[str, Any] | None = None, *, parent: SessionParent | None = None) -> TurnResult:
        """Run one prompt in a fresh session and close it."""
        session = await self.start_session(params, parent=parent)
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

    def _tools(self, definition: ResolvedAgent, session_id: str, params: dict[str, Any]) -> list[BoundTool]:
        return bind_tools(
            definition,
            session_id,
            params,
            agent_name=self.definition.name,
            options=self._options,
            sub_agents=self._sub_agents,
        )


class AgentSession:
    """One session: turns pass through before_turn, the harness, before_response and after_turn."""

    def __init__(self, session_id: str, policy: Policy, harness: HarnessSession, output: SessionOutput | None = None) -> None:
        self.id = session_id
        self.policy = policy
        self._harness = harness
        self._output = output
        self._ended = False
        self._closed = False
        self._answers = 0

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
        turn = harness_turn(await self._harness.send(text))
        shaped, cost, usage = Answer(turn.text), turn.cost_usd, turn.usage
        if self._output is not None:
            produced = await produce(self._output, self._harness, turn)
            cost = produced.cost_usd
            if produced.errors:
                retries = self._output.spec.retries
                reason = f"the answer did not match the declared output after {retries + 1} attempt{'s' if retries else ''}: {'; '.join(produced.errors)}"
                return TurnResult(
                    "invalid",
                    event="output",
                    reason=reason,
                    ended=self._ended,
                    cost_usd=cost,
                    usage=usage,
                    code="output-invalid",
                    errors=produced.errors,
                )
            self._answers += 1
            shaped = await answer(self._output.spec, produced, self.policy, text, f"{self.id}:ui:{self._answers}")
        response = shaped.text
        extra: dict[str, Any] = {}
        if shaped.output is not UNSET:
            extra["output"] = shaped.output
        if shaped.ui is not None:
            extra["ui"] = shaped.ui
        spent: dict[str, Any] = {}
        if cost is not None:
            spent["cost_usd"] = cost
        if usage is not None:
            spent["usage"] = usage
        decision = await self.policy.evaluate("before_response", {"input": text, "response": response, **extra})
        after = await self.policy.evaluate(
            "after_turn", {"input": text, "response": response if decision.verdict == "allow" else None, **spent}
        )
        if after.verdict == "deny":
            self._ended = True
        if decision.verdict == "deny":
            return TurnResult("withheld", event="before_response", reason=decision.reason or "withheld", ended=self._ended)
        return TurnResult(
            "ok",
            text=response,
            ended=self._ended,
            cost_usd=cost,
            usage=usage,
            output=shaped.output,
            ui=shaped.ui,
            ui_withheld=shaped.ui_withheld,
        )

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
