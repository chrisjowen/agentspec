"""The shared runtime: bind an agent to a harness adapter and run sessions through the agent/v1 events."""

from __future__ import annotations

import asyncio
import os
import uuid
from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import datetime
from typing import Any, Literal

from crewcompose import LimitCap, Lock, RegistryResolver

from .adapter import (
    BoundTool,
    HarnessAdapter,
    HarnessSession,
    PlanWorkspace,
    SessionPlan,
    SubAgentPlan,
    ToolImplementation,
)
from .agent_options import AgentOptions as AgentOptions
from .bindings import env_secrets as env_secrets
from .bindings import track_secrets
from .capabilities import CORE_PARTS, Support, budget_issues, unsupported_issues, workspace_notices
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
from .media import MediaFetcher, TurnInput
from .memory.admin import MemoryOwner, forget_memories, list_memories
from .memory.sources import SessionSources, check_providers, index_knowledge
from .memory.types import Identity, KnowledgeIndex, KnowledgeIndexer, MemoryItem
from .output import SessionOutput, session_output
from .params import describe_params
from .params import validate_params as validate_params
from .policy import Approver, HookFailure, Policy, PolicyObserver
from .preflight import EnvironmentResolver, SecretResolver, assert_preflight, fill_server
from .preflight import fill_remote_secrets as fill_remote_secrets
from .remote import RemoteOptions
from .session import AgentSession, NativeSession, Redactor, SessionRuntime, TurnResult, TurnStore
from .session_agent import agent_for_session
from .session_record import check_resumable, new_session_record
from .session_tools import SessionExtras, agent_prompt, agent_tools, needs_of
from .sessions.memory import MemorySessionStore
from .sessions.recorder import HistoryTurn, TurnRecorder, history_of, transcript
from .sessions.types import SessionStore, SessionStoreError
from .tools import denied_message as denied_message
from .tools import to_text as to_text
from .tools import tool_gate
from .types import ResolvedAgent, WorkspaceSpec
from .workspace import WorkspaceGuard

#: `Agent.plan`'s default output: a fresh `session_output()`.
_NEW_OUTPUT: Any = object()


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
    sessions: SessionStore | None = None,
    knowledge_indexer: KnowledgeIndexer | None = None,
    redact: Redactor | None = None,
    now: Callable[[], datetime] | None = None,
    summarizers: dict[str, Summarizer] | None = None,
    fetch_media: MediaFetcher | None = None,
    environment: EnvironmentResolver | None = None,
    tool_secrets: dict[str, list[str]] | None = None,
    workspace_root: str | None = None,
) -> Agent:
    """Load (if given a path), validate and bind an agent to a harness.

    Fails before any session starts if the file is invalid, a handler, provider, tool
    implementation or secret is missing, or the harness cannot carry a part the agent uses.

    `instrumentation` is telemetry and run tracking for every session. By default `crewcompose_otel`
    is attached when an OTLP endpoint is configured and `crewcompose_mlops` when the file has an
    `mlops` block (see `default_instrumentation`); `False` turns both off. `environment`,
    `tool_secrets` and `workspace_root` are as for `AgentOptions` (agent/v1 §6.6, §10).
    """
    options = AgentOptions(
        adapter=adapter,
        handlers=handlers or HandlerRegistry(),
        tools=tools or {},
        doubles=doubles or {},
        approve=approve,
        secrets=secrets or env_secrets,
        extensions=extensions or {},
        ignore_extensions=ignore_extensions or [],
        render_prompt=render_prompt,
        on_hook_error=on_hook_error,
        remote=remote,
        observe=observe,
        sessions=sessions,
        knowledge_indexer=knowledge_indexer,
        redact=redact,
        now=now,
        summarizers=summarizers or {},
        fetch_media=fetch_media,
        environment=environment or os.environ.get,
        tool_secrets=tool_secrets or {},
        workspace_root=workspace_root,
    )
    definition = (
        source
        if isinstance(source, ResolvedAgent)
        else load_agent(source, registry=registry, handlers=options.handlers.catalog(), lock=lock)
    )
    options.instrumentation = resolve_instrumentation(instrumentation, agent_blocks(definition))
    return Agent.bind(definition, options)


@dataclass(slots=True)
class _Prepared:
    """What a session plan comes with that only the runtime sees."""

    plan: SessionPlan
    sources: SessionSources
    recorder: TurnRecorder
    filled: dict[str, str]
    output: SessionOutput | None = None


class Agent:
    """An agent bound to a harness. Start sessions with `start_session`, or resume a stored one with `resume_session`."""

    def __init__(
        self,
        definition: ResolvedAgent,
        options: AgentOptions,
        sub_agents: dict[str, Agent],
        appliers: dict[str, ExtensionApplier],
        sessions: SessionStore,
        indexes: dict[str, KnowledgeIndex],
        observe: PolicyObserver | None = None,
        notices: list[UnsupportedIssue] | None = None,
    ) -> None:
        self.definition = definition
        self.adapter = options.adapter
        #: Where this agent's sessions are kept.
        self.sessions = sessions
        #: What the operator should know: workspace parts a `best_effort` workspace leaves unenforced, and parts an optional secret disabled.
        self.notices = notices or []
        self._options = options
        self._sub_agents = sub_agents
        self._appliers = appliers
        self._indexes = indexes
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
        gaps = unsupported_issues(definition, options.adapter.capabilities)
        # The core carries out io, model.fallback and model.context itself, so no adapter can drop them silently.
        issues.extend(issue for issue in gaps if issue.part in CORE_PARTS)
        # A workspace the harness cannot enforce is refused here too, whatever the adapter's own prepare checks: never silently weakened.
        issues.extend(issue for issue in gaps if issue.part.startswith("workspace."))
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
        check_providers(definition, options.handlers)
        sessions = options.sessions if options.sessions is not None else MemorySessionStore()
        if definition.session is not None and definition.session.durable and not sessions.durable:
            raise BindingError(
                f'agent "{definition.name}" asks for durable sessions (session.durable: true), but the session store is not durable'
            )
        # Pre-flight: every required secret and environment value now, all missing ones at once. Sessions fill their own copies.
        checked = assert_preflight(definition, needs_of(options))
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
        notices = [
            *workspace_notices(definition, options.adapter.capabilities),
            *(
                UnsupportedIssue(part, "/" + part.replace(".", "/", 1), f"disabled: {reason}")
                for part, reason in checked.disabled.items()
            ),
        ]
        indexes = index_knowledge(definition, options.knowledge_indexer)
        return cls(
            definition,
            options,
            sub_agents,
            appliers,
            sessions,
            indexes,
            compose_observers(options.observe, instrumented),
            notices,
        )

    async def start_session(
        self,
        params: dict[str, Any] | None = None,
        session_id: str | None = None,
        *,
        identity: Identity | None = None,
        prompt_append: str | None = None,
        tools: list[BoundTool] | None = None,
        subagents: list[SubAgentPlan] | None = None,
        parent: SessionParent | None = None,
        limits: dict[LimitCap, float] | None = None,
        workspace_root: str | None = None,
        boundaries: list[WorkspaceSpec] | None = None,
        cwd: str | None = None,
        inherited_cwd: str | None = None,
    ) -> AgentSession:
        """Validate params, run `on_session_start`, store the session, then open the harness session.

        `identity` is who the session is for: the ids `user`, `tenant` and `crew` memories are
        bound to. The other keyword arguments are what a crew adds to a member's session (see `plan`).
        """
        extras = SessionExtras(
            prompt_append, tools, subagents, parent, limits, workspace_root, boundaries, cwd, inherited_cwd
        )
        prepared = self._prepare(params, session_id, identity, extras, [], self.session_output())
        plan = prepared.plan
        start = await plan.policy.evaluate("on_session_start", {"params": plan.params, "resumed": False})
        if start.verdict == "deny":
            raise SessionDeniedError("on_session_start", start.reason)
        record = await self.sessions.create(
            new_session_record(self.definition, plan.session_id, plan.params, identity, self._options.session_retention)
        )
        harness = await self.adapter.create_session(plan)
        return self._session(prepared, 0, False, harness, record["generation"])

    async def resume_session(
        self, session_id: str, *, identity: Identity | None = None, allow_changed: bool = False
    ) -> AgentSession:
        """Resume a stored session on this agent's harness.

        Its turns are replayed into a new harness session (or, for a harness that cannot be seeded,
        into the prompt) and new turns continue after them. Refused when the session ended, belongs
        to another agent, or the agent file or lock changed since it started (unless `allow_changed`).
        """
        stored = await self.sessions.load(session_id)
        if stored is None:
            raise SessionStoreError("not-found", f"no session {session_id}")
        session, turns = stored.session, stored.turns
        check_resumable(session, self.definition, identity=identity, allow_changed=allow_changed)
        support = self.adapter.capabilities["sessions.resume"]
        if support.support == "unsupported":
            raise UnsupportedFeatureError(self.adapter.id, [UnsupportedIssue("sessions.resume", "", support.note)])
        prepared = self._prepare(
            session["params"],
            session_id,
            session.get("identity"),
            SessionExtras(),
            history_of(turns),
            self.session_output(),
        )
        # The session's limits continue from its stored counters: resuming does not reset a budget (§7.5).
        counters = next((turn["counters"] for turn in reversed(turns) if "counters" in turn), None)
        if counters is not None:
            prepared.plan.limits.restore(counters)
        start = await prepared.plan.policy.evaluate(
            "on_session_start", {"params": prepared.plan.params, "resumed": True}
        )
        if start.verdict == "deny":
            raise SessionDeniedError("on_session_start", start.reason)
        harness = await self.adapter.create_session(prepared.plan)
        return self._session(prepared, len(turns), True, harness, session["generation"])

    async def memories(self, owner: MemoryOwner) -> dict[str, list[MemoryItem]]:
        """Every item the agent's memories hold for an owner, by memory: how a user sees what the agent remembers about them.

        A recall like any other: `after_recall` runs per memory, and a denied memory's items are withheld.
        """
        return await list_memories(self.definition, self._options, owner)

    async def forget(self, owner: MemoryOwner, memory: str | None = None) -> dict[str, int]:
        """Delete everything the agent's memories hold for an owner ("forget me"), or one memory's. Returns the count deleted, by memory.

        `on_memory_forget` runs hooks only, so nothing can block or alter the deletion.
        """
        return await forget_memories(self.definition, self._options, owner, memory)

    def _session(
        self, prepared: _Prepared, turns: int, resumed: bool, harness: HarnessSession, generation: str
    ) -> AgentSession:
        plan, runtime = prepared.plan, self._runtime(prepared, turns, resumed, generation)
        return AgentSession(
            plan.session_id,
            plan.policy,
            harness,
            plan.limits,
            plan.fallback,
            runtime,
            prepared.output,
            io=self.definition.io,
            harness_id=self.adapter.id,
            fetch_media=self._options.fetch_media,
        )

    def _runtime(self, prepared: _Prepared, turns: int, resumed: bool, generation: str) -> SessionRuntime:
        return SessionRuntime(
            self.sessions,
            prepared.sources,
            prepared.recorder,
            prepared.filled,
            generation,
            self._options.redact,
            turns,
            resumed,
        )

    def session_output(self, support: Support | None = None) -> SessionOutput | None:
        """How one session of this agent produces its declared output: natively, or by the generated
        `respond` tool. `support` overrides the adapter's own declared capability, for callers that
        must always use the emulated path (a native sub-agent's delegation gate has no channel for
        a native structured value)."""
        spec = self.definition.output
        if spec is None:
            return None
        resolved = (
            support
            if support is not None
            else self.adapter.capabilities["output.ui" if spec.kind == "ui" else "output.json"].support
        )
        return session_output(spec, resolved)

    def plan(
        self,
        params: dict[str, Any] | None = None,
        session_id: str | None = None,
        *,
        identity: Identity | None = None,
        prompt_append: str | None = None,
        tools: list[BoundTool] | None = None,
        subagents: list[SubAgentPlan] | None = None,
        parent: SessionParent | None = None,
        limits: dict[LimitCap, float] | None = None,
        output: SessionOutput | None = _NEW_OUTPUT,
        workspace_root: str | None = None,
        boundaries: list[WorkspaceSpec] | None = None,
        cwd: str | None = None,
        inherited_cwd: str | None = None,
    ) -> SessionPlan:
        """The session plan a harness would be given, without running any event or opening a session.

        The caller then owns the plan's policy events. `prompt_append` is appended to the prompt (a member's
        `overrides.prompt_append`); `tools` are extra tools, such as a lead's delegate tools, that
        pass through the agent's tool guards like its own; `subagents` are delegates for the
        harness to run as native sub-agents; `parent` is the session or crew run this one is
        started from, for telemetry; `limits` are tighter caps (a member's `overrides.limits`),
        each applied as the smaller of it and the agent's own. `output` is how the session
        produces its declared output (by default a fresh `session_output()`); its `respond` tool
        and prompt are added. `workspace_root` and `boundaries` are where the session's workspace
        is rooted and the boundaries a parent agent or a crew grants on top of the agent's own: the
        effective boundary is their intersection (agent/v1 §6.6). `cwd` is a crew override's explicit
        cwd, relative to `workspace_root`, winning over the agent's own declared `workspace.cwd`;
        `inherited_cwd` is a parent's effective cwd, used only when this agent declares no workspace.
        """
        out = self.session_output() if output is _NEW_OUTPUT else output
        extras = SessionExtras(
            prompt_append, tools, subagents, parent, limits, workspace_root, boundaries, cwd, inherited_cwd
        )
        return self._prepare(params, session_id, identity, extras, [], out).plan

    def delegate(
        self,
        params: dict[str, Any] | None = None,
        session_id: str | None = None,
        *,
        identity: Identity | None = None,
        prompt_append: str | None = None,
        parent: SessionParent | None = None,
        limits: dict[LimitCap, float] | None = None,
        boundaries: list[WorkspaceSpec] | None = None,
        cwd: str | None = None,
        output: SessionOutput | None = _NEW_OUTPUT,
    ) -> NativeSession:
        """A session for the lead's harness to run as a native sub-agent (a crew delegate).

        Its plan (whose `limits` meter counts each delegation as a turn), and `start`, which stores the
        session as `start_session` does. The caller runs its session and turn events around each
        delegation and stores each delegation as a turn. The other arguments are as for `plan`.
        """
        out = self.session_output() if output is _NEW_OUTPUT else output
        extras = SessionExtras(prompt_append, parent=parent, limits=limits, boundaries=boundaries, cwd=cwd)
        prepared = self._prepare(params, session_id, identity, extras, [], out)
        plan = prepared.plan

        async def start() -> TurnStore:
            record = await self.sessions.create(
                new_session_record(
                    self.definition, plan.session_id, plan.params, identity, self._options.session_retention
                )
            )
            return TurnStore(plan.session_id, self._runtime(prepared, 0, False, record["generation"]))

        return NativeSession(plan, start)

    def _prepare(
        self,
        params: dict[str, Any] | None,
        session_id: str | None,
        identity: Identity | None,
        extras: SessionExtras,
        history: list[HistoryTurn],
        out: SessionOutput | None,
    ) -> _Prepared:
        options = self._options
        # Pre-flight again, before on_session_start: a secret can go away between bind and session.
        disabled = assert_preflight(self.definition, needs_of(options)).disabled
        supplied = params or {}
        params = validate_params(self.definition, supplied)
        # File params are described, never inlined, wherever params reach text or guards (SPEC.md §5.1).
        described = describe_params(self.definition, params, supplied)
        # Templates filled and when: applied once, here: the harness only ever sees this view.
        definition = agent_for_session(self.definition, described, options.handlers.catalog())
        session_id = session_id or str(uuid.uuid4())
        own = [self.definition.workspace] if self.definition.workspace is not None else []
        effective_cwd = (
            extras.cwd
            if extras.cwd is not None
            else (None if self.definition.workspace is not None else extras.inherited_cwd)
        )
        root = extras.workspace_root or options.workspace_root or os.getcwd()
        workspace = WorkspaceGuard(root, [*own, *(extras.boundaries or [])], effective_cwd)
        bounded = bool(workspace.boundaries)
        recorder = TurnRecorder()
        policy = Policy(
            definition,
            SessionInfo(session_id, definition.name, described, extras.parent),
            options.handlers,
            options.approve,
            options.on_hook_error,
            observe=compose_observers(self._observe, recorder.observe),
        )
        # Every secret the session fills goes through this resolver, so its stored turns can be kept free of them.
        resolver, filled = track_secrets(options.secrets)
        needs = replace(needs_of(options), secrets=resolver)
        sources = SessionSources(
            definition,
            options.handlers,
            self._indexes,
            identity or {},
            session_id,
            policy,
            resolver,
            options.now,
            needs.environment,
        )
        prompt = "\n\n".join(
            p
            for p in (
                agent_prompt(definition, described, options, self._appliers),
                extras.prompt_append,
                out.prompt if out else None,
            )
            if p
        )
        # A harness that cannot be seeded with prior messages gets them as a prompt section.
        seed = history
        if history and self.adapter.capabilities["sessions.resume"].support != "native":
            prompt = f"{prompt}\n\n{transcript(history)}"
            seed = []
        tightened = tighten_limits(definition.limits, extras.limits)
        budget = budget_issues(tightened, getattr(self.adapter, "crew", None))
        if budget:
            raise UnsupportedFeatureError(self.adapter.id, budget)
        meter = SessionMeter(tightened, policy)
        own_tools = agent_tools(
            self.definition,
            definition,
            options,
            self._sub_agents,
            session_id,
            params,
            meter,
            workspace,
            disabled,
            needs,
        )
        bound = [*own_tools, *sources.tools(), *(extras.tools or []), *([out.tool] if out and out.tool else [])]
        names: set[str] = set()
        for tool in bound:
            if tool.name in names:
                raise BindingError(
                    f'tool "{tool.name}" is defined twice (a memory or knowledge source generates it too)'
                )
            names.add(tool.name)
        servers = []
        for server in definition.mcp:
            if f"mcp.{server.name}" in disabled or (
                server.transport == "http" and bounded and not workspace.allows_url(server.url or "")
            ):
                continue
            server = fill_server(server, needs, self.definition.environment)
            servers.append(replace(server, cwd=workspace.cwd) if server.transport == "stdio" and bounded else server)
        model = definition.model
        plan = SessionPlan(
            agent=definition,
            session_id=session_id,
            prompt=prompt,
            model=model,
            params=params,
            tools=bound,
            mcp=servers,
            skills=definition.skills,
            gate=tool_gate(policy, bound, meter, workspace, getattr(self.adapter, "tool_arguments", None) or {}),
            policy=policy,
            limits=meter,
            fallback=ModelFallback(model, policy, bool(bound) or bool(definition.mcp)),
            subagents=list(extras.subagents or []),
            history=seed,
            context=ContextManager(model.context, policy, options.summarizers) if model and model.context else None,
            output=out.plan if out else None,
            workspace=PlanWorkspace(workspace.root, workspace.cwd) if bounded else None,
        )
        return _Prepared(plan, sources, recorder, filled, out)

    async def run(
        self,
        input: TurnInput,
        params: dict[str, Any] | None = None,
        *,
        identity: Identity | None = None,
        parent: SessionParent | None = None,
        cancelled: asyncio.Event | ExternalCancellation | None = None,
        workspace_root: str | None = None,
        boundaries: list[WorkspaceSpec] | None = None,
        inherited_cwd: str | None = None,
    ) -> TurnResult:
        """Run one prompt (text, or message parts) in a fresh session and close it."""
        session = await self.start_session(
            params,
            identity=identity,
            parent=parent,
            workspace_root=workspace_root,
            boundaries=boundaries,
            inherited_cwd=inherited_cwd,
        )
        try:
            return await session.turn(input, cancelled=cancelled)
        finally:
            await session.close()
