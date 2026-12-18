"""The shared runtime: bind an agent to a harness adapter and run sessions through the agent/v1 events."""

from __future__ import annotations

import os
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Literal

from agentspec import Lock, RegistryResolver

from .adapter import (
    UNSET,
    BoundTool,
    HarnessAdapter,
    HarnessSession,
    SessionPlan,
    SubAgentPlan,
    ToolImplementation,
)
from .agent_options import AgentOptions as AgentOptions
from .bindings import SecretResolver, fill_secrets, track_secrets
from .bindings import env_secrets as env_secrets
from .bindings import fill_remote_secrets as fill_remote_secrets
from .capabilities import IO_PARTS, Support, unsupported_issues
from .errors import BindingError, SessionDeniedError, UnsupportedFeatureError, UnsupportedIssue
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
from .media import MediaFetcher, Part, TextPart, TurnInput
from .memory.admin import MemoryOwner, forget_memories, list_memories
from .memory.sources import SessionSources, check_providers, index_knowledge
from .memory.types import (
    Identity,
    KnowledgeIndex,
    KnowledgeIndexer,
    MemoryItem,
)
from .output import SessionOutput, json_text, session_output
from .params import describe_params
from .params import validate_params as validate_params
from .policy import Approver, HookFailure, Policy, PolicyObserver
from .remote import RemoteOptions
from .session import AgentSession, NativeSession, Redactor, SessionRuntime, TurnResult, TurnStore
from .session_agent import agent_for_session
from .session_record import check_resumable, new_session_record
from .sessions.memory import MemorySessionStore
from .sessions.recorder import HistoryTurn, TurnRecorder, history_of, transcript
from .sessions.types import SessionStore, SessionStoreError
from .tools import ToolBinding, bind_tools, tool_gate
from .tools import denied_message as denied_message
from .tools import to_text as to_text
from .types import ResolvedAgent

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
    fetch_media: MediaFetcher | None = None,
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
        fetch_media=fetch_media,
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
        # The core enforces io itself, so no adapter can drop media it cannot carry.
        issues.extend(issue for issue in unsupported_issues(definition, options.adapter.capabilities) if issue.part in IO_PARTS)
        if issues:
            raise UnsupportedFeatureError(options.adapter.id, issues)
        missing = [
            t.name
            for t in definition.tools
            if t.kind == "function" and t.name not in options.tools and t.name not in options.doubles
        ]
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
        prepared = self._prepare(params, session_id, identity, prompt_append, tools, subagents, [], parent, self.session_output())
        plan = prepared.plan
        start = await plan.policy.evaluate("on_session_start", {"params": plan.params, "resumed": False})
        if start.verdict == "deny":
            raise SessionDeniedError("on_session_start", start.reason)
        await self.sessions.create(new_session_record(self.definition, plan.session_id, plan.params, identity, self._options.session_retention))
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
        check_resumable(session, self.definition, identity=identity, allow_changed=allow_changed)
        support = self.adapter.capabilities["sessions.resume"]
        if support.support == "unsupported":
            raise UnsupportedFeatureError(self.adapter.id, [UnsupportedIssue("sessions.resume", "", support.note)])
        prepared = self._prepare(session["params"], session_id, session.get("identity"), None, None, None, history_of(turns), None, self.session_output())
        start = await prepared.plan.policy.evaluate("on_session_start", {"params": prepared.plan.params, "resumed": True})
        if start.verdict == "deny":
            raise SessionDeniedError("on_session_start", start.reason)
        harness = await self.adapter.create_session(prepared.plan)
        return self._session(prepared, len(turns), True, harness)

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

    def _session(self, prepared: _Prepared, turns: int, resumed: bool, harness: HarnessSession) -> AgentSession:
        plan, runtime = prepared.plan, self._runtime(prepared, turns, resumed)
        options = self._options
        return AgentSession(
            plan.session_id, plan.policy, harness, runtime, prepared.output, io=self.definition.io, harness_id=self.adapter.id, fetch_media=options.fetch_media
        )

    def _runtime(self, prepared: _Prepared, turns: int, resumed: bool) -> SessionRuntime:
        return SessionRuntime(self.sessions, prepared.sources, prepared.recorder, prepared.filled, self._options.redact, turns, resumed)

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
        identity: Identity | None = None,
        prompt_append: str | None = None,
        tools: list[BoundTool] | None = None,
        subagents: list[SubAgentPlan] | None = None,
        parent: SessionParent | None = None,
        output: SessionOutput | None = _NEW_OUTPUT,
    ) -> SessionPlan:
        """The session plan a harness would be given, without running any event or opening a session.

        The caller then owns the plan's policy events. `prompt_append` is appended to the prompt (a member's
        `overrides.prompt_append`); `tools` are extra tools, such as a lead's delegate tools, that
        pass through the agent's tool guards like its own; `subagents` are delegates for the
        harness to run as native sub-agents; `parent` is the session or crew run this one is
        started from, for telemetry. `output` is how the session produces its declared output
        (by default a fresh `session_output()`); its `respond` tool and prompt are added.
        """
        out = self.session_output() if output is _NEW_OUTPUT else output
        return self._prepare(params, session_id, identity, prompt_append, tools, subagents, [], parent, out).plan

    def delegate(
        self,
        params: dict[str, Any] | None = None,
        session_id: str | None = None,
        *,
        identity: Identity | None = None,
        prompt_append: str | None = None,
        parent: SessionParent | None = None,
        output: SessionOutput | None = _NEW_OUTPUT,
    ) -> NativeSession:
        """A session for the lead's harness to run as a native sub-agent (a crew delegate).

        Its plan, and `start`, which stores the session as `start_session` does. The caller runs its
        session and turn events around each delegation and stores each delegation as a turn.
        `output` is as for `plan`.
        """
        out = self.session_output() if output is _NEW_OUTPUT else output
        prepared = self._prepare(params, session_id, identity, prompt_append, None, None, [], parent, out)
        plan = prepared.plan

        async def start() -> TurnStore:
            await self.sessions.create(new_session_record(self.definition, plan.session_id, plan.params, identity, self._options.session_retention))
            return TurnStore(plan.session_id, self._runtime(prepared, 0, False))

        return NativeSession(plan, start)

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
        out: SessionOutput | None = None,
    ) -> _Prepared:
        supplied = params or {}
        params = validate_params(self.definition, supplied)
        # File params are described, never inlined, wherever params reach text or guards (SPEC.md §5.1).
        described = describe_params(self.definition, params, supplied)
        # Templates filled and when: applied once, here: the harness only ever sees this view.
        definition = agent_for_session(self.definition, described, self._options.handlers.catalog())
        session_id = session_id or str(uuid.uuid4())
        recorder = TurnRecorder()
        policy = Policy(
            definition,
            SessionInfo(session_id, definition.name, described, parent),
            self._options.handlers,
            self._options.approve,
            self._options.on_hook_error,
            observe=compose_observers(self._observe, recorder.observe),
        )
        resolver, filled = track_secrets(self._options.secrets)
        sources = SessionSources(definition, self._options.handlers, self._indexes, identity or {}, session_id, policy, resolver, self._options.now)
        prompt = "\n\n".join(p for p in (self._prompt(definition, described), prompt_append, out.prompt if out else None) if p)
        # A harness that cannot be seeded with prior messages gets them as a prompt section.
        seed = history
        if history and self.adapter.capabilities["sessions.resume"].support != "native":
            prompt = f"{prompt}\n\n{transcript(history)}"
            seed = []
        bound = [*self._tools(definition, session_id, params, resolver), *sources.tools(), *(tools or []), *([out.tool] if out and out.tool else [])]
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
            gate=tool_gate(policy, bound),
            policy=policy,
            subagents=list(subagents or []),
            history=seed,
            output=out.plan if out else None,
        )
        return _Prepared(plan, sources, recorder, filled, out)

    async def run(
        self, input: TurnInput, params: dict[str, Any] | None = None, *, identity: Identity | None = None, parent: SessionParent | None = None
    ) -> TurnResult:
        """Run one prompt (text, or message parts) in a fresh session and close it."""
        session = await self.start_session(params, identity=identity, parent=parent)
        try:
            return await session.turn(input)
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
        """The agent's own tools; `secrets` fills remote agents' placeholders, so the session can track what it filled."""
        remotes = {
            tool.name: fill_remote_secrets(tool.remote, secrets, f'remote agent tool "{tool.name}"')
            for tool in definition.tools
            if tool.kind == "remote" and tool.name not in self._options.doubles
        }

        async def run_sub_agent(name: str, prompt: str, sub_params: dict[str, Any]) -> list[Part]:
            result = await self._sub_agents[name].run(prompt, sub_params, parent=SessionParent(session_id, name))
            if result.status != "ok":
                return [TextPart(f"[sub-agent {name}: {result.reason}]")]
            parts = list(result.parts) if result.parts is not None else [TextPart(result.text or "")]
            if result.output is UNSET:
                return parts
            # A sub-agent's declared output is its tool result, as JSON, with any files it returned.
            return [TextPart(json_text(result.output)), *(p for p in parts if not isinstance(p, TextPart))]

        options = self._options
        binding = ToolBinding(
            self.definition.name, session_id, params, self.definition.io, options.tools, run_sub_agent, remotes, options.remote, options.fetch_media, options.doubles
        )
        return bind_tools(definition.tools, binding)
