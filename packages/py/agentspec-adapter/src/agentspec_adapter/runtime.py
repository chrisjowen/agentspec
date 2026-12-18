"""The shared runtime: bind an agent to a harness adapter and run sessions through the agent/v1 events."""

from __future__ import annotations

import hashlib
import inspect
import json
import os
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Literal

from agentspec import Lock, RegistryResolver, serialize_lock

from .adapter import (
    BoundTool,
    GateDecision,
    HarnessAdapter,
    HarnessSession,
    SessionPlan,
    SubAgentPlan,
    ToolCallInfo,
    ToolContext,
    ToolImplementation,
)
from .bindings import (
    SecretResolver,
    env_secrets,
    fill_deep,
    fill_remote_secrets,
    fill_secrets,
    track_secrets,
    validate_params,
)
from .errors import BindingError, SessionDeniedError, SessionResumeError, UnsupportedFeatureError, UnsupportedIssue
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
from .memory.sources import SessionSources, check_providers, index_knowledge
from .memory.types import (
    Identity,
    KnowledgeIndex,
    KnowledgeIndexer,
    MemoryItem,
    MemoryProvider,
    MemoryRequest,
    ScopeKey,
)
from .policy import Approver, HookFailure, Policy, PolicyObserver
from .remote import RemoteOptions, connect_remote
from .session import AgentSession, Redactor, SessionRuntime, TurnResult
from .session_agent import agent_for_session
from .sessions.memory import MemorySessionStore
from .sessions.recorder import HistoryTurn, TurnRecorder, history_of, transcript
from .sessions.types import NewSession, SessionStore, SessionStoreError
from .types import RemoteSpec, ResolvedAgent


class MemoryOwner(Identity, total=False):
    """The identities `memories` and `forget` act on: a user, a tenant, a crew run or one session."""

    session: str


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


def _lock_hash(lock: Lock) -> str:
    """The hash a session records of the lock its agent was held to."""
    return f"sha256-{hashlib.sha256(serialize_lock(lock).encode('utf-8')).hexdigest()}"


def _identity(identity: Identity | None) -> dict[str, str]:
    return {k: v for k, v in sorted((identity or {}).items()) if v is not None}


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
    #: Hook and guard handlers and memory and knowledge providers. Every one the agent names must be registered.
    handlers: HandlerRegistry = field(default_factory=HandlerRegistry)
    #: Implementations of the agent's function tools (including tool-set tools), by name.
    tools: dict[str, ToolImplementation] = field(default_factory=dict)
    #: Decides guard `ask` verdicts. Without one, `ask` denies.
    approve: Approver | None = None
    #: Fills `${secret:NAME}` placeholders. Defaults to environment variables.
    secrets: SecretResolver = env_secrets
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
    #: Where sessions are kept. Default: a MemorySessionStore of this agent's own, which is not durable.
    sessions: SessionStore | None = None
    #: Builds each knowledge part's search index. Default: `lexical_indexer`.
    knowledge_indexer: KnowledgeIndexer | None = None
    #: Redacts a turn before it is stored, after filled secrets have been replaced by their placeholders.
    redact: Redactor | None = None
    #: The clock memory retention is checked against. Default: the wall clock.
    now: Callable[[], datetime] | None = None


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
    sessions: SessionStore | None = None,
    knowledge_indexer: KnowledgeIndexer | None = None,
    redact: Redactor | None = None,
    now: Callable[[], datetime] | None = None,
) -> Agent:
    """Load (if given a path), validate and bind an agent to a harness.

    Fails before any session starts if the file is invalid, a handler, provider, tool
    implementation or secret is missing, or the harness cannot carry a part the agent uses.

    `instrumentation` is telemetry and run tracking for every session. By default `agentspec_otel`
    is attached when an OTLP endpoint is configured and `agentspec_mlops` when the file has an
    `mlops` block (see `default_instrumentation`); `False` turns both off.
    """
    options = AgentOptions(
        adapter=adapter,
        handlers=handlers or HandlerRegistry(),
        tools=tools or {},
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
    ) -> None:
        self.definition = definition
        self.adapter = options.adapter
        #: Where this agent's sessions are kept.
        self.sessions = sessions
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
        if issues:
            raise UnsupportedFeatureError(options.adapter.id, issues)
        missing = [t.name for t in definition.tools if t.kind == "function" and t.name not in options.tools]
        if missing:
            raise BindingError(f"no implementation for tool{'s' if len(missing) > 1 else ''} {', '.join(repr(m) for m in missing)}")
        check_providers(definition, options.handlers)
        sessions = options.sessions if options.sessions is not None else MemorySessionStore()
        if definition.session is not None and definition.session.durable and not sessions.durable:
            raise BindingError(f'agent "{definition.name}" asks for durable sessions (session.durable: true), but the session store is not durable')
        # Check every secret is available now; sessions fill their own copies, so the definition keeps its placeholders.
        for server in definition.mcp:
            fill_secrets(server, options.secrets)
        for tool in definition.tools:
            if tool.kind == "remote":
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
        sub_agents = {t.name: cls.bind(t.agent, options) for t in definition.tools if t.kind == "agent"}
        return cls(
            definition,
            options,
            sub_agents,
            appliers,
            sessions,
            index_knowledge(definition, options.knowledge_indexer),
            compose_observers(options.observe, instrumented),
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
    ) -> AgentSession:
        """Validate params, run `on_session_start`, store the session, then open the harness session.

        `identity` is who the session is for: the ids `user`, `tenant` and `crew` memories are
        bound to. The other keyword arguments are what a crew adds to a member's session (see `plan`).
        """
        prepared = self._prepare(params, session_id, identity, prompt_append, tools, subagents, [], parent)
        plan = prepared.plan
        start = await plan.policy.evaluate("on_session_start", {"params": plan.params, "resumed": False})
        if start.verdict == "deny":
            raise SessionDeniedError("on_session_start", start.reason)
        record: NewSession = {"id": plan.session_id, "agent": self.definition.name, "params": plan.params}
        if self.definition.hash is not None:
            record["agentHash"] = self.definition.hash
        if self.definition.lock is not None:
            record["lockHash"] = _lock_hash(self.definition.lock)
        if identity is not None:
            record["identity"] = identity
        if self.definition.session is not None and self.definition.session.retention is not None:
            record["retention"] = self.definition.session.retention
        await self.sessions.create(record)
        harness = await self.adapter.create_session(plan)
        return self._session(prepared, 0, False, harness)

    async def resume_session(self, session_id: str, *, identity: Identity | None = None, allow_changed: bool = False) -> AgentSession:
        """Resume a stored session on this agent's harness.

        Its turns are replayed into a new harness session (or, for a harness that cannot be seeded,
        into the prompt) and new turns continue after them. Refused when the session ended, belongs
        to another agent, or the agent file or lock changed since it started (unless `allow_changed`).
        """
        stored = await self.sessions.load(session_id)
        if stored is None:
            raise SessionStoreError("not-found", f"no session {session_id}")
        session, turns = stored.session, stored.turns
        if session["agent"] != self.definition.name:
            raise SessionResumeError(session_id, f'it belongs to agent "{session["agent"]}"')
        if session["status"] == "ended":
            raise SessionResumeError(session_id, "it has ended (an after_turn guard denied)")
        if not allow_changed:
            stored_hash = session.get("agentHash")
            if stored_hash is not None and self.definition.hash is not None and stored_hash != self.definition.hash:
                raise SessionResumeError(session_id, "the agent file changed since it started; pass allow_changed to resume it anyway")
            lock = _lock_hash(self.definition.lock) if self.definition.lock is not None else None
            if session.get("lockHash") != lock:
                raise SessionResumeError(session_id, "the lock changed since it started; pass allow_changed to resume it anyway")
        if identity is not None and _identity(identity) != _identity(session.get("identity")):
            raise SessionResumeError(session_id, "the identity differs from the one it started with")
        support = self.adapter.capabilities["sessions.resume"]
        if support.support == "unsupported":
            raise UnsupportedFeatureError(self.adapter.id, [UnsupportedIssue("sessions.resume", "", support.note)])
        prepared = self._prepare(session["params"], session_id, session.get("identity"), None, None, None, history_of(turns))
        start = await prepared.plan.policy.evaluate("on_session_start", {"params": prepared.plan.params, "resumed": True})
        if start.verdict == "deny":
            raise SessionDeniedError("on_session_start", start.reason)
        harness = await self.adapter.create_session(prepared.plan)
        return self._session(prepared, len(turns), True, harness)

    async def memories(self, owner: MemoryOwner) -> dict[str, list[MemoryItem]]:
        """Every item the agent's memories hold for an owner, by memory: how a user sees what the agent remembers about them.

        A recall like any other: `after_recall` runs per memory, and a denied memory's items are withheld.
        """
        out: dict[str, list[MemoryItem]] = {}
        policy = self._admin_policy()
        for name, provider, request in self._owned(owner):
            items = await provider.list(request)
            decision = await policy.evaluate("after_recall", {"items": [item.text for item in items], "scope": request.scope.scope}, memory=name)
            out[name] = items if decision.verdict == "allow" else []
        return out

    async def forget(self, owner: MemoryOwner, memory: str | None = None) -> dict[str, int]:
        """Delete everything the agent's memories hold for an owner ("forget me"), or one memory's. Returns the count deleted, by memory.

        A deletion the person asked for, not a recall or a write: `on_memory_forget` runs hooks
        only, so nothing here can be blocked or altered.
        """
        out: dict[str, int] = {}
        policy = self._admin_policy()
        for name, provider, request in self._owned(owner):
            if memory is not None and memory != name:
                continue
            count = await provider.forget(request)
            out[name] = count
            await policy.evaluate("on_memory_forget", {"scope": request.scope.scope, "ids": "all", "count": count}, memory=name)
        return out

    def _admin_policy(self) -> Policy:
        """A policy for the administrative memory API, which runs outside any one session."""
        return Policy(
            self.definition,
            SessionInfo(str(uuid.uuid4()), self.definition.name, {}),
            self._options.handlers,
            self._options.approve,
            self._options.on_hook_error,
        )

    def _owned(self, owner: MemoryOwner) -> list[tuple[str, MemoryProvider, MemoryRequest]]:
        """The memories whose scope the owner names (user, tenant, crew or session), with their provider and the request that reaches them."""
        out: list[tuple[str, MemoryProvider, MemoryRequest]] = []
        for memory in self.definition.memory:
            id = None if memory.scope == "agent" else owner.get(memory.scope)
            if id is None or id == "":
                continue
            config = fill_deep(memory.with_, self._options.secrets, f'memory "{memory.name}"')
            request = MemoryRequest(memory.name, self.definition.name, ScopeKey(memory.scope, id), config, memory.retention_ms)
            provider = self._options.handlers.get_memory(memory.provider)
            assert provider is not None  # checked when the agent was bound
            out.append((memory.name, provider, request))
        return out

    def _session(self, prepared: _Prepared, turns: int, resumed: bool, harness: HarnessSession) -> AgentSession:
        runtime = SessionRuntime(self.sessions, prepared.sources, prepared.recorder, prepared.filled, self._options.redact, turns, resumed)
        return AgentSession(prepared.plan.session_id, prepared.plan.policy, harness, runtime)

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
    ) -> SessionPlan:
        """The session plan a harness would be given, without running any event or opening a session.

        A crew uses it to hand a delegate to its lead's harness as a native sub-agent; the caller
        then owns the plan's policy events. `prompt_append` is appended to the prompt (a member's
        `overrides.prompt_append`); `tools` are extra tools, such as a lead's delegate tools, that
        pass through the agent's tool guards like its own; `subagents` are delegates for the
        harness to run as native sub-agents; `parent` is the session or crew run this one is
        started from, for telemetry.
        """
        return self._prepare(params, session_id, identity, prompt_append, tools, subagents, [], parent).plan

    def _prepare(
        self,
        params: dict[str, Any] | None,
        session_id: str | None,
        identity: Identity | None,
        prompt_append: str | None,
        tools: list[BoundTool] | None,
        subagents: list[SubAgentPlan] | None,
        history: list[HistoryTurn],
        parent: SessionParent | None = None,
    ) -> _Prepared:
        params = validate_params(self.definition, params or {})
        # Templates filled and when: applied once, here: the harness only ever sees this view.
        definition = agent_for_session(self.definition, params, self._options.handlers.catalog())
        session_id = session_id or str(uuid.uuid4())
        recorder = TurnRecorder()
        policy = Policy(
            definition,
            SessionInfo(session_id, definition.name, params, parent),
            self._options.handlers,
            self._options.approve,
            self._options.on_hook_error,
            observe=compose_observers(self._observe, recorder.observe),
        )
        resolver, filled = track_secrets(self._options.secrets)
        sources = SessionSources(definition, self._options.handlers, self._indexes, identity or {}, session_id, policy, resolver, self._options.now)
        prompt = self._prompt(definition, params)
        if prompt_append:
            prompt = f"{prompt}\n\n{prompt_append}"
        # A harness that cannot be seeded with prior messages gets them as a prompt section.
        seed = history
        if history and self.adapter.capabilities["sessions.resume"].support != "native":
            prompt = f"{prompt}\n\n{transcript(history)}"
            seed = []
        bound = [*self._tools(definition, session_id, params, resolver), *sources.tools(), *(tools or [])]
        names: set[str] = set()
        for tool in bound:
            if tool.name in names:
                raise BindingError(f'tool "{tool.name}" is defined twice (a memory or knowledge source generates it too)')
            names.add(tool.name)
        plan = SessionPlan(
            agent=definition,
            session_id=session_id,
            prompt=prompt,
            model=definition.model,
            params=params,
            tools=bound,
            mcp=[fill_secrets(server, resolver) for server in definition.mcp],
            skills=definition.skills,
            gate=_Gate(policy),
            policy=policy,
            subagents=list(subagents or []),
            history=seed,
        )
        return _Prepared(plan, sources, recorder, filled)

    async def run(
        self, text: str, params: dict[str, Any] | None = None, *, identity: Identity | None = None, parent: SessionParent | None = None
    ) -> TurnResult:
        """Run one prompt in a fresh session and close it."""
        session = await self.start_session(params, identity=identity, parent=parent)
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

    def _tools(self, definition: ResolvedAgent, session_id: str, params: dict[str, Any], secrets: SecretResolver) -> list[BoundTool]:
        bound: list[BoundTool] = []
        for tool in definition.tools:
            if tool.kind == "function":
                impl = self._options.tools[tool.name]

                async def invoke(args: dict[str, Any], impl: ToolImplementation = impl) -> str:
                    return to_text(
                        await _maybe_await(impl(args, ToolContext(session_id, self.definition.name, params)))
                    )

                bound.append(BoundTool(tool.name, tool.description, tool.parameters, "function", invoke))
                continue
            if tool.kind == "remote":
                spec = fill_remote_secrets(tool.remote, secrets, f'remote agent tool "{tool.name}"')

                async def call_remote(args: dict[str, Any], spec: RemoteSpec = spec) -> str:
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
                result = await sub.run(str(args.get("prompt", "")), args.get("params") or {}, parent=SessionParent(session_id, name))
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
