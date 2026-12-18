"""The crew runtime: bind a crew's members to their harnesses and remote agents, and run it through its pattern."""

from __future__ import annotations

import asyncio
import contextlib
import os
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal

from crewcompose import Lock, RegistryResolver

from ..adapter import HarnessAdapter, ToolImplementation
from ..capabilities import override_workspace_issues, override_workspace_notices
from ..errors import BindingError, CrewLimitError, SessionDeniedError, UnsupportedFeatureError, UnsupportedIssue
from ..extensions import ExtensionApplier
from ..handlers import HandlerRegistry, SessionInfo
from ..human import HumanChannel
from ..instrumentation import (
    Instrumentation,
    InstrumentedTarget,
    agent_blocks,
    bind_instrumentation,
    compose_observers,
    resolve_instrumentation,
)
from ..load import AUTO
from ..policy import Approver, HookFailure, Policy, PolicyObserver
from ..preflight import EnvironmentResolver, Needs, assert_crew_preflight, fill_remote_secrets
from ..remote import RemoteConnection, RemoteOptions, connect_remote
from ..runtime import Agent, AgentOptions, SecretResolver
from ..sessions.types import SessionStore
from .compose import crew_views
from .context import CrewContext, CrewRun
from .load import load_crew
from .registry import PatternRegistry, pattern_package, standard_patterns
from .sessions import message_refused
from .strategy import PatternCheck, PatternCheckContext, PatternStrategy
from .types import NO_CREW_CAPABILITIES, CrewCapabilities, CrewEvent, CrewMember, CrewResult, ResolvedCrew


def _capabilities_of(adapter: HarnessAdapter) -> CrewCapabilities:
    return getattr(adapter, "crew", None) or NO_CREW_CAPABILITIES


async def create_crew(
    source: str | os.PathLike[str] | ResolvedCrew,
    adapter: HarnessAdapter,
    *,
    adapters: dict[str, HarnessAdapter] | None = None,
    handlers: HandlerRegistry | None = None,
    tools: dict[str, ToolImplementation] | None = None,
    member_tools: dict[str, dict[str, ToolImplementation]] | None = None,
    doubles: dict[str, ToolImplementation] | None = None,
    approve: Approver | None = None,
    secrets: SecretResolver | None = None,
    extensions: dict[str, ExtensionApplier] | None = None,
    ignore_extensions: list[str] | None = None,
    on_hook_error: Callable[[HookFailure], None] | None = None,
    patterns: PatternRegistry | None = None,
    human: HumanChannel | None = None,
    remote: RemoteOptions | None = None,
    registry: RegistryResolver | None = None,
    lock: Lock | bool | str = AUTO,
    observe: PolicyObserver | None = None,
    instrumentation: list[Instrumentation] | Literal[False] | None = None,
    sessions: SessionStore | None = None,
    environment: EnvironmentResolver | None = None,
    workspace_root: str | os.PathLike[str] | None = None,
) -> Crew:
    """Load (if given a path), validate and bind a crew.

    Fails before anything runs if the file is invalid, a member cannot be bound to its harness,
    a remote member cannot be reached, no runner is registered for the pattern, or a member
    lacks a capability the pattern needs.

    * `adapter`: the harness local members run on; `adapters`: a different one for some members, by name.
    * `handlers`: hook and guard handlers, for the crew and for every local member.
    * `tools`: function tool implementations shared by every local member; `member_tools`: for one
      member, by member name then tool name, merged over `tools`; `doubles`: stand-ins for local
      members' tools by name (eval doubles; see `AgentOptions.doubles`).
    * `approve`, `secrets`, `environment`, `extensions`, `ignore_extensions`, `on_hook_error`: as for `create_agent`.
    * `workspace_root`: the root local members' workspaces are relative to (default the working directory).
    * `patterns`: the pattern strategies the host provides (default: `standard_patterns()`, which
      finds installed pattern packages).
    * `human`: reaches a person, for patterns that ask one (human@1).
    * `remote`: how remote members and remote tools are reached.
    * `registry`, `lock`: for loading by path.
    * `observe`: sees every event the crew evaluates and every event of its local members' sessions.
    * `instrumentation`: telemetry and run tracking, as for `create_agent`.
    * `sessions`: where local members' sessions are kept. A crew with `session.durable: true` needs a
      durable store. Default: each member's own memory store.
    """
    handlers = handlers or HandlerRegistry()
    secrets = secrets or os.environ.get
    environment = environment or os.environ.get
    crew = (
        source
        if isinstance(source, ResolvedCrew)
        else load_crew(source, registry=registry, handlers=handlers.catalog(), lock=lock)
    )
    if crew.session is not None and crew.session.durable and not (sessions is not None and sessions.durable):
        raise BindingError(
            f'crew "{crew.name}" asks for durable member sessions (session.durable: true), and no durable session store is given'
        )
    # Pre-flight: the crew's own secrets and every local member's, all missing ones at once, before anything connects.
    local = [(m.name, m.agent) for m in crew.members if m.kind == "local"]
    assert_crew_preflight(
        crew.name, crew.secrets, crew.environment, local, Needs(secrets, environment), crew.secrets_declared
    )
    registry_ = patterns or standard_patterns()
    # The strategy for the crew's pattern and for every pattern nested in its block.
    strategies: dict[str, PatternStrategy] = {}
    views = crew_views(crew)
    for view, _ in views:
        major = int(view.pattern.version.split(".")[0])
        key = f"{view.pattern.id}@{major}"
        if key in strategies:
            continue
        strategy = registry_.get(view.pattern.id, major)
        if strategy is None:
            raise BindingError(
                f"no runner is registered for pattern {key} ({view.pattern.ref}); install {pattern_package(view.pattern.id)} or register one in patterns"
            )
        strategies[key] = strategy

    member_blocks = [b for m in crew.members if m.kind == "local" for b in agent_blocks(m.agent)]
    instruments = resolve_instrumentation(instrumentation, member_blocks)
    agents: dict[str, Agent] = {}
    bound_adapters: dict[str, HarnessAdapter] = {}
    connections: dict[str, RemoteConnection] = {}
    members: list[CrewMember] = []
    # Capabilities: a member's own workspace (checked by Agent.bind), its crew override's (checked here, since
    # Agent.bind does not see it), the pattern's, the budget's, then whatever the runner asks for given the block.
    issues: list[UnsupportedIssue] = []
    notices: list[UnsupportedIssue] = []
    try:
        for spec in crew.members:
            if spec.kind == "local":
                member_adapter = (adapters or {}).get(spec.name, adapter)
                member_agent = Agent.bind(
                    spec.agent,
                    AgentOptions(
                        adapter=member_adapter,
                        handlers=handlers,
                        tools={**(tools or {}), **(member_tools or {}).get(spec.name, {})},
                        doubles=doubles or {},
                        approve=approve,
                        secrets=secrets,
                        environment=environment,
                        workspace_root=os.fspath(workspace_root) if workspace_root is not None else None,
                        extensions=extensions or {},
                        ignore_extensions=ignore_extensions or [],
                        on_hook_error=on_hook_error,
                        remote=remote,
                        observe=observe,
                        instrumentation=instruments,
                        sessions=sessions,
                        # A member whose own file sets no session retention takes the crew's.
                        session_retention=crew.session.retention if crew.session is not None else None,
                    ),
                )
                agents[spec.name] = member_agent
                notices.extend(
                    UnsupportedIssue(n.part, f"/members/{spec.name}{n.pointer}", n.message)
                    for n in member_agent.notices
                )
                if spec.overrides.workspace is not None:
                    issues.extend(
                        UnsupportedIssue(i.part, f"/members/{spec.name}/overrides/workspace", i.message)
                        for i in override_workspace_issues(
                            spec.agent.mcp, spec.overrides.workspace, member_adapter.capabilities
                        )
                    )
                    notices.extend(
                        UnsupportedIssue(n.part, f"/members/{spec.name}/overrides/workspace", n.message)
                        for n in override_workspace_notices(
                            spec.agent.mcp, spec.overrides.workspace, member_adapter.capabilities
                        )
                    )
                bound_adapters[spec.name] = member_adapter
                members.append(
                    CrewMember(
                        spec.name,
                        spec.description,
                        "local",
                        _capabilities_of(member_adapter),
                        member_adapter.id,
                        spec,
                        spec.role,
                    )
                )
            else:
                filled = fill_remote_secrets(
                    spec.remote, secrets, f'remote member "{spec.name}"', environment, crew.environment
                )
                connection = await connect_remote(filled, remote)
                connections[spec.name] = connection
                description = (
                    spec.description if spec.description != spec.name else (connection.description or spec.name)
                )
                members.append(
                    CrewMember(
                        spec.name,
                        description,
                        "remote",
                        connection.capabilities,
                        f"remote:{filled.protocol}",
                        spec,
                        spec.role,
                    )
                )

        def need(capability: str, names: list[str], pointer: str, why: str) -> None:
            for member in members:
                if member.name in names and not member.capabilities.get(capability, False):  # type: ignore[misc]
                    issues.append(
                        UnsupportedIssue(
                            f"crew.{capability}",
                            pointer,
                            f'member "{member.name}" ({member.runs_on}) lacks {capability}, which {why}',
                        )
                    )

        everyone = [m.name for m in members]
        if crew.limits.budget_usd is not None:
            need("cost_reporting", everyone, "/limits/budget_usd", "a budget needs to count spend")
        check_context = PatternCheckContext(bound_adapters, handlers, human)
        for view, at in views:
            for capability in view.pattern.requires:
                need(capability, everyone, f"{at}/pattern", f"{view.pattern.ref} requires of every member")
            strategy = strategies[f"{view.pattern.id}@{int(view.pattern.version.split('.')[0])}"]
            check = getattr(strategy, "check", None)
            checked: PatternCheck = check(view, members, check_context) if check is not None else PatternCheck()
            for requirement in checked.requires:
                need(requirement.capability, requirement.members, at + requirement.pointer, requirement.why)
            issues.extend(UnsupportedIssue(i.part, at + i.pointer, i.message) for i in checked.issues)
        if issues:
            runs_on = " and ".join(dict.fromkeys(m.runs_on for m in members))
            raise UnsupportedFeatureError(f'crew "{crew.name}"', issues, f"on {runs_on}")
    except BaseException:
        for connection in connections.values():
            with contextlib.suppress(Exception):
                await connection.close()
        raise
    crew_blocks = {k: v for b in member_blocks for k, v in b.items()}
    crew_observe = compose_observers(
        observe,
        bind_instrumentation(
            instruments, InstrumentedTarget("crew", crew.name, secrets, blocks=crew_blocks, version=crew.version)
        ),
    )
    options = _CrewOptions(handlers, approve, on_hook_error, human, crew_observe)
    return Crew(crew, strategies, members, agents, bound_adapters, connections, options, notices)


@dataclass(frozen=True, slots=True)
class _CrewOptions:
    handlers: HandlerRegistry
    approve: Approver | None
    on_hook_error: Callable[[HookFailure], None] | None
    human: HumanChannel | None
    observe: PolicyObserver | None = None


class Crew:
    """A crew bound to its members' harnesses and remote agents. Run it with `run`."""

    def __init__(
        self,
        definition: ResolvedCrew,
        strategies: dict[str, PatternStrategy],
        members: list[CrewMember],
        agents: dict[str, Agent],
        adapters: dict[str, HarnessAdapter],
        connections: dict[str, RemoteConnection],
        options: _CrewOptions,
        notices: list[UnsupportedIssue] | None = None,
    ) -> None:
        self.definition = definition
        self.members = members
        #: What the operator should know: every local member's own `best_effort` workspace gaps, and its crew override's (agent/v1 §6.6).
        self.notices = notices or []
        self._strategies = strategies
        self._agents = agents
        self._adapters = adapters
        self._connections = connections
        self._options = options

    def agent(self, name: str) -> Agent | None:
        """The member's bound agent, for a local member."""
        return self._agents.get(name)

    def adapter(self, name: str) -> HarnessAdapter | None:
        """The member's harness adapter, for a local member."""
        return self._adapters.get(name)

    async def run(self, input: str, *, on_event: Callable[[CrewEvent], None] | None = None) -> CrewResult:
        """Run the crew once on an input: `on_crew_start`, the pattern, the outcome, then `on_crew_end`.

        `on_event` receives each delivered message, and text as streaming members produce it.
        """
        run_id = str(uuid.uuid4())
        policy = Policy(
            self.definition,
            SessionInfo(run_id, self.definition.name, {}),
            self._options.handlers,
            self._options.approve,
            self._options.on_hook_error,
            observe=self._options.observe,
        )
        start = await policy.evaluate("on_crew_start", {"input": input})
        if start.verdict == "deny":
            raise SessionDeniedError("on_crew_start", start.reason)

        run = CrewRun(
            self,
            run_id,
            policy,
            self._agents,
            self._connections,
            self._strategies,
            self._options.handlers,
            self._options.human,
            on_event,
        )
        context = CrewContext(run, self.definition, input)
        strategy = self._strategies[
            f"{self.definition.pattern.id}@{int(self.definition.pattern.version.split('.')[0])}"
        ]
        result: CrewResult | None = None

        async def work() -> CrewResult:
            outcome = await strategy.run(context)
            return await context.finish(outcome)

        try:
            timeout = self.definition.limits.timeout_ms
            if timeout is None:
                result = await work()
            else:
                try:
                    result = await asyncio.wait_for(work(), timeout / 1000)
                except TimeoutError as error:
                    raise CrewLimitError(
                        "timeout", f'crew "{self.definition.name}" ran past its {timeout} ms timeout'
                    ) from error
            return result
        finally:
            await context.stop_all()
            end: dict[str, Any] = (
                {"status": result.status, "text": result.text} if result is not None else {"status": "failed"}
            )
            if result is not None and result.decision is not None:
                end["decision"] = result.decision
            await policy.evaluate("on_crew_end", end)

    async def close(self) -> None:
        """Close the connections to remote members."""
        for connection in self._connections.values():
            with contextlib.suppress(Exception):
                await connection.close()


__all__ = [
    "Crew",
    "CrewContext",
    "CrewEvent",
    "CrewMember",
    "CrewResult",
    "PatternRegistry",
    "create_crew",
    "message_refused",
]
