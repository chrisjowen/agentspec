"""The shared runtime: bind an agent to a harness adapter and run sessions through the agent/v1 events."""

from __future__ import annotations

import asyncio
import os
import re
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from typing import Any, Literal

from agentspec import LimitCap, Lock, RegistryResolver

from .adapter import (
    UNSET,
    BoundTool,
    HarnessAdapter,
    SessionPlan,
    SubAgentPlan,
    ToolImplementation,
)
from .capabilities import CORE_PARTS, Support, budget_issues, unsupported_issues
from .context import ContextManager, HandlerSummarizer, Summarizer
from .errors import BindingError, SessionDeniedError, UnsupportedFeatureError, UnsupportedIssue
from .extensions import DEFAULT_EXTENSION_APPLIERS, ExtensionApplier
from .fallback import ModelFallback
from .handlers import HandlerRegistry, SessionInfo, SessionParent
from .instrumentation import (
    Instrumentation,
    InstrumentedTarget,
    agent_blocks,
    bind_instrumentation,
    compose_observers,
    resolve_instrumentation,
)
from .limits import ExternalCancellation, SessionMeter, tighten_limits
from .load import AUTO, load_agent
from .media import MediaFetcher, Part, TextPart, TurnInput
from .output import SessionOutput, json_text, session_output
from .params import describe_params
from .params import validate_params as validate_params
from .policy import Approver, HookFailure, Policy, PolicyObserver
from .remote import RemoteOptions
from .session import AgentSession as AgentSession
from .session import TurnResult as TurnResult
from .session_agent import agent_for_session
from .tools import ToolBinding, bind_tools, tool_gate
from .tools import denied_message as denied_message
from .tools import to_text as to_text
from .types import McpServerSpec, RemoteSpec, ResolvedAgent

#: Looks up a secret by name; None when the secret is not available.
SecretResolver = Callable[[str], "str | None"]

#: `Agent.plan`'s default output: a fresh `session_output()`.
_NEW_OUTPUT: Any = object()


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
    #: Summarisers by name, for `model.context.summarizer.handler` (§5.7). Every one the agent names must be registered.
    summarizers: dict[str, Summarizer] = field(default_factory=dict)
    #: Fetches URL parts (agent/v1 §5.5), after `before_turn` guards have seen the URL. Without one, a
    #: URL part in a turn or a tool result is refused with MediaError.
    fetch_media: MediaFetcher | None = None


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
    summarizers: dict[str, Summarizer] | None = None,
    fetch_media: MediaFetcher | None = None,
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
        summarizers=summarizers or {},
        fetch_media=fetch_media,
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
        issues.extend(budget_issues(definition.limits, getattr(options.adapter, "crew", None)))
        # The core carries out io, model.fallback and model.context itself, so no adapter can drop them silently.
        issues.extend(issue for issue in unsupported_issues(definition, options.adapter.capabilities) if issue.part in CORE_PARTS)
        if issues:
            raise UnsupportedFeatureError(options.adapter.id, issues)
        summarizer = definition.model.context.summarizer if definition.model and definition.model.context else None
        if isinstance(summarizer, HandlerSummarizer) and summarizer.handler not in options.summarizers:
            raise BindingError(f'no summariser "{summarizer.handler}" (model.context.summarizer.handler) is registered')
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
            _fill_secrets(server, options.secrets)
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
        limits: dict[LimitCap, float] | None = None,
    ) -> AgentSession:
        """Validate params, run `on_session_start`, then open the harness session.

        The keyword arguments are what a crew adds to a member's session (see `plan`).
        """
        output = self.session_output()
        plan = self.plan(
            params,
            session_id,
            prompt_append=prompt_append,
            tools=tools,
            subagents=subagents,
            parent=parent,
            limits=limits,
            output=output,
        )
        start = await plan.policy.evaluate("on_session_start", {"params": plan.params})
        if start.verdict == "deny":
            raise SessionDeniedError("on_session_start", start.reason)
        harness = await self.adapter.create_session(plan)
        return AgentSession(
            plan.session_id,
            plan.policy,
            harness,
            plan.limits,
            plan.fallback,
            output,
            io=self.definition.io,
            harness_id=self.adapter.id,
            fetch_media=self._options.fetch_media,
        )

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
        limits: dict[LimitCap, float] | None = None,
        output: SessionOutput | None = _NEW_OUTPUT,
    ) -> SessionPlan:
        """The session plan a harness would be given, without running any event or opening a session.

        A crew uses it to hand a delegate to its lead's harness as a native sub-agent; the caller
        then owns the plan's policy events. `prompt_append` is appended to the prompt (a member's
        `overrides.prompt_append`); `tools` are extra tools, such as a lead's delegate tools, that
        pass through the agent's tool guards like its own; `subagents` are delegates for the
        harness to run as native sub-agents; `parent` is the session or crew run this one is
        started from, for telemetry; `limits` are tighter caps (a member's `overrides.limits`),
        each applied as the smaller of it and the agent's own. `output` is how the session
        produces its declared output (by default a fresh `session_output()`); its `respond` tool
        and prompt are added.
        """
        out = self.session_output() if output is _NEW_OUTPUT else output
        supplied = params or {}
        params = validate_params(self.definition, supplied)
        # File params are described, never inlined, wherever params reach text or guards (SPEC.md §5.1).
        described = describe_params(self.definition, params, supplied)
        # Templates filled and when: applied once, here: the harness only ever sees this view.
        definition = agent_for_session(self.definition, described, self._options.handlers.catalog())
        session_id = session_id or str(uuid.uuid4())
        policy = Policy(
            definition,
            SessionInfo(session_id, definition.name, described, parent),
            self._options.handlers,
            self._options.approve,
            self._options.on_hook_error,
            observe=self._observe,
        )
        prompt = "\n\n".join(p for p in (self._prompt(definition, described), prompt_append, out.prompt if out else None) if p)
        tightened = tighten_limits(definition.limits, limits)
        budget = budget_issues(tightened, getattr(self.adapter, "crew", None))
        if budget:
            raise UnsupportedFeatureError(self.adapter.id, budget)
        meter = SessionMeter(tightened, policy)
        model = definition.model
        bound = [*self._tools(definition, session_id, params, meter), *(tools or []), *([out.tool] if out and out.tool else [])]
        return SessionPlan(
            agent=definition,
            session_id=session_id,
            prompt=prompt,
            model=model,
            params=params,
            tools=bound,
            mcp=[_fill_secrets(server, self._options.secrets) for server in definition.mcp],
            skills=definition.skills,
            gate=tool_gate(policy, bound, meter),
            policy=policy,
            limits=meter,
            fallback=ModelFallback(model, policy, bool(bound) or bool(definition.mcp)),
            subagents=list(subagents or []),
            context=ContextManager(model.context, policy, self._options.summarizers) if model and model.context else None,
            output=out.plan if out else None,
        )

    async def run(
        self,
        input: TurnInput,
        params: dict[str, Any] | None = None,
        *,
        parent: SessionParent | None = None,
        cancelled: asyncio.Event | ExternalCancellation | None = None,
    ) -> TurnResult:
        """Run one prompt (text, or message parts) in a fresh session and close it."""
        session = await self.start_session(params, parent=parent)
        try:
            return await session.turn(input, cancelled=cancelled)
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

    def _tools(self, definition: ResolvedAgent, session_id: str, params: dict[str, Any], meter: SessionMeter) -> list[BoundTool]:
        remotes = {
            tool.name: fill_remote_secrets(tool.remote, self._options.secrets, f'remote agent tool "{tool.name}"')
            for tool in definition.tools
            if tool.kind == "remote" and tool.name not in self._options.doubles
        }

        async def run_sub_agent(name: str, prompt: str, sub_params: dict[str, Any]) -> list[Part]:
            result = await self._sub_agents[name].run(prompt, sub_params, parent=SessionParent(session_id, name), cancelled=meter.cascade)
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
            definition.tools,
            ToolBinding(
                agent=self.definition.name,
                session_id=session_id,
                params=params,
                io=self.definition.io,
                implementations=self._options.tools,
                run_sub_agent=run_sub_agent,
                remotes=remotes,
                remote=self._options.remote,
                fetch_media=self._options.fetch_media,
                doubles=self._options.doubles,
                limits=meter,
            ),
        )
