"""The crew runtime: bind a crew's members to their harnesses and remote agents, and run it through its pattern."""

from __future__ import annotations

import asyncio
import contextlib
import os
import uuid
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field
from typing import Any, Literal

from agentspec import Lock, RegistryResolver

from ..adapter import BoundTool, DelegationResult, GateDecision, HarnessAdapter, SubAgentPlan, ToolImplementation
from ..errors import BindingError, CrewLimitError, SessionDeniedError, UnsupportedFeatureError, UnsupportedIssue
from ..extensions import ExtensionApplier
from ..handlers import HandlerRegistry, SessionInfo
from ..load import AUTO
from ..policy import Approver, Decision, HookFailure, Policy
from ..remote import RemoteConnection, RemoteOptions, connect_remote
from ..runtime import Agent, AgentOptions, AgentSession, SecretResolver, fill_remote_secrets
from .load import load_crew
from .patterns import PatternCheck, PatternOutcome, PatternRegistry, PatternRunner, standard_patterns
from .types import (
    NO_CREW_CAPABILITIES,
    CrewCapabilities,
    Envelope,
    MemberReply,
    MemberSession,
    MemberSpec,
    ResolvedCrew,
    SessionEvent,
)


@dataclass(frozen=True, slots=True)
class CrewEvent:
    """What a run streams to `on_event`: each delivered `message`, and `delta` text as streaming members produce it."""

    type: Literal["message", "delta"]
    message: Envelope | None = None
    member: str | None = None
    text: str = ""


@dataclass(slots=True)
class CrewResult:
    #: `no-decision` when a vote decided nothing (or was stopped); `ok` otherwise.
    status: Literal["ok", "no-decision"]
    #: The crew's answer: the lead's, the winning option, the judge's or the report.
    text: str
    transcript: list[Envelope]
    #: Spend reported by members that report cost.
    cost_usd: float = 0.0
    decision: str | None = None
    votes: dict[str, str | None] | None = None


@dataclass(slots=True)
class CrewMember:
    """A member as patterns see it."""

    name: str
    description: str
    kind: Literal["local", "remote"]
    capabilities: CrewCapabilities
    #: The harness id for a local member, `remote:<protocol>` for a remote one.
    runs_on: str
    spec: MemberSpec
    role: str | None = None


def message_refused(member: str, reply: MemberReply) -> str:
    """The text a sender is shown in place of a reply that did not come."""
    return f"[{member}: {'message denied' if reply.status == 'denied' else 'reply withheld'}: {reply.reason}]"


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
    approve: Approver | None = None,
    secrets: SecretResolver | None = None,
    extensions: dict[str, ExtensionApplier] | None = None,
    ignore_extensions: list[str] | None = None,
    on_hook_error: Callable[[HookFailure], None] | None = None,
    patterns: PatternRegistry | None = None,
    remote: RemoteOptions | None = None,
    registry: RegistryResolver | None = None,
    lock: Lock | bool | str = AUTO,
) -> Crew:
    """Load (if given a path), validate and bind a crew.

    Fails before anything runs if the file is invalid, a member cannot be bound to its harness,
    a remote member cannot be reached, no runner is registered for the pattern, or a member
    lacks a capability the pattern needs.

    * `adapter`: the harness local members run on; `adapters`: a different one for some members, by name.
    * `handlers`: hook and guard handlers, for the crew and for every local member.
    * `tools`: function tool implementations shared by every local member; `member_tools`: for one
      member, by member name then tool name, merged over `tools`.
    * `approve`, `secrets`, `extensions`, `ignore_extensions`, `on_hook_error`: as for `create_agent`.
    * `patterns`: the pattern runners the host provides (default: orchestrator@1 and committee@1).
    * `remote`: how remote members and remote tools are reached.
    * `registry`, `lock`: for loading by path.
    """
    handlers = handlers or HandlerRegistry()
    secrets = secrets or os.environ.get
    crew = source if isinstance(source, ResolvedCrew) else load_crew(source, registry=registry, handlers=handlers.catalog(), lock=lock)
    runners = patterns or standard_patterns()
    major = int(crew.pattern.version.split(".")[0])
    runner = runners.get(crew.pattern.id, major)
    if runner is None:
        raise BindingError(f"no runner is registered for pattern {crew.pattern.id}@{major} ({crew.pattern.ref}); register one in patterns")

    agents: dict[str, Agent] = {}
    bound_adapters: dict[str, HarnessAdapter] = {}
    connections: dict[str, RemoteConnection] = {}
    members: list[CrewMember] = []
    try:
        for spec in crew.members:
            if spec.kind == "local":
                member_adapter = (adapters or {}).get(spec.name, adapter)
                agents[spec.name] = Agent.bind(
                    spec.agent,
                    AgentOptions(
                        adapter=member_adapter,
                        handlers=handlers,
                        tools={**(tools or {}), **(member_tools or {}).get(spec.name, {})},
                        approve=approve,
                        secrets=secrets,
                        extensions=extensions or {},
                        ignore_extensions=ignore_extensions or [],
                        on_hook_error=on_hook_error,
                        remote=remote,
                    ),
                )
                bound_adapters[spec.name] = member_adapter
                members.append(CrewMember(spec.name, spec.description, "local", _capabilities_of(member_adapter), member_adapter.id, spec, spec.role))
            else:
                filled = fill_remote_secrets(spec.remote, secrets, f'remote member "{spec.name}"')
                connection = await connect_remote(filled, remote)
                connections[spec.name] = connection
                description = spec.description if spec.description != spec.name else (connection.description or spec.name)
                members.append(CrewMember(spec.name, description, "remote", connection.capabilities, f"remote:{filled.protocol}", spec, spec.role))

        # Capabilities: the pattern's, the budget's, then whatever the runner asks for given the block.
        issues: list[UnsupportedIssue] = []

        def need(capability: str, names: list[str], pointer: str, why: str) -> None:
            for member in members:
                if member.name in names and not member.capabilities.get(capability, False):  # type: ignore[misc]
                    issues.append(UnsupportedIssue(f"crew.{capability}", pointer, f'member "{member.name}" ({member.runs_on}) lacks {capability}, which {why}'))

        everyone = [m.name for m in members]
        for capability in crew.pattern.requires:
            need(capability, everyone, "/pattern", f"{crew.pattern.ref} requires of every member")
        if crew.limits.budget_usd is not None:
            need("cost_reporting", everyone, "/limits/budget_usd", "a budget needs to count spend")
        check = getattr(runner, "check", None)
        checked: PatternCheck = check(crew, members, bound_adapters) if check is not None else PatternCheck()
        for requirement in checked.requires:
            need(requirement.capability, requirement.members, requirement.pointer, requirement.why)
        issues.extend(checked.issues)
        if issues:
            runs_on = " and ".join(dict.fromkeys(m.runs_on for m in members))
            raise UnsupportedFeatureError(f'crew "{crew.name}"', issues, f"on {runs_on}")
    except BaseException:
        for connection in connections.values():
            with contextlib.suppress(Exception):
                await connection.close()
        raise
    options = _CrewOptions(handlers, approve, on_hook_error)
    return Crew(crew, runner, members, agents, bound_adapters, connections, options)


@dataclass(frozen=True, slots=True)
class _CrewOptions:
    handlers: HandlerRegistry
    approve: Approver | None
    on_hook_error: Callable[[HookFailure], None] | None


class Crew:
    """A crew bound to its members' harnesses and remote agents. Run it with `run`."""

    def __init__(
        self,
        definition: ResolvedCrew,
        runner: PatternRunner,
        members: list[CrewMember],
        agents: dict[str, Agent],
        adapters: dict[str, HarnessAdapter],
        connections: dict[str, RemoteConnection],
        options: _CrewOptions,
    ) -> None:
        self.definition = definition
        self.members = members
        self._runner = runner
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
        policy = Policy(self.definition, SessionInfo(run_id, self.definition.name, {}), self._options.handlers, self._options.approve, self._options.on_hook_error)
        start = await policy.evaluate("on_crew_start", {"input": input})
        if start.verdict == "deny":
            raise SessionDeniedError("on_crew_start", start.reason)

        context = CrewContext(self, run_id, input, policy, self._agents, self._connections, on_event)
        result: CrewResult | None = None

        async def work() -> CrewResult:
            outcome = await self._runner.run(context)
            return await context.finish(outcome)

        try:
            timeout = self.definition.limits.timeout_ms
            if timeout is None:
                result = await work()
            else:
                try:
                    result = await asyncio.wait_for(work(), timeout / 1000)
                except TimeoutError as error:
                    raise CrewLimitError("timeout", f'crew "{self.definition.name}" ran past its {timeout} ms timeout') from error
            return result
        finally:
            await context.stop_all()
            end: dict[str, Any] = {"status": result.status, "text": result.text} if result is not None else {"status": "failed"}
            if result is not None and result.decision is not None:
                end["decision"] = result.decision
            await policy.evaluate("on_crew_end", end)

    async def close(self) -> None:
        """Close the connections to remote members."""
        for connection in self._connections.values():
            with contextlib.suppress(Exception):
                await connection.close()


class CrewContext:
    """What a pattern runner works with during one run.

    Every message goes through `send`, which runs the crew's guards and hooks, records the
    transcript, enforces the limits and starts member sessions as they are first needed.
    """

    def __init__(
        self,
        owner: Crew,
        run_id: str,
        input: str,
        policy: Policy,
        agents: dict[str, Agent],
        connections: dict[str, RemoteConnection],
        on_event: Callable[[CrewEvent], None] | None,
    ) -> None:
        self.crew = owner.definition
        self.run_id = run_id
        self.input = input
        self.transcript: list[Envelope] = []
        self.cost_usd = 0.0
        self._owner = owner
        self._policy = policy
        self._agents = agents
        self._connections = connections
        self._on_event = on_event
        self._sessions: dict[str, MemberSession] = {}
        self._opening: dict[str, asyncio.Future[MemberSession]] = {}
        self._native: dict[str, _NativeDelegate] = {}
        self._messages = 0

    @property
    def block(self) -> dict[str, Any]:
        """The pattern's block as written in the crew file."""
        return self.crew.block if isinstance(self.crew.block, dict) else {}

    @property
    def members(self) -> list[CrewMember]:
        return self._owner.members

    def harness(self, name: str) -> HarnessAdapter | None:
        """The harness a local member runs on."""
        return self._owner.adapter(name)

    def member(self, name: str) -> CrewMember:
        member = next((m for m in self._owner.members if m.name == name), None)
        if member is None:
            raise KeyError(f'crew "{self.crew.name}" has no member "{name}"')
        return member

    async def emit(self, event: str, data: dict[str, Any] | None = None, *, from_: str | None = None, to: str | None = None) -> Decision:
        """Fire a crew event (`on_round_end`, `before_vote` or one of the pattern's own) and return the guards' decision."""
        return await self._policy.evaluate(event, data or {}, from_=from_, to=to)

    def visible_to(self, member: str) -> list[Envelope]:
        """The messages `member` may be shown now, by its `overrides.visibility`."""
        visibility = self.member(member).spec.overrides.visibility
        if visibility == "none":
            return []
        return [m for m in self.transcript if m.from_ == member or m.to == member or (visibility == "transcript" and m.visibility == "crew")]

    async def start(self, name: str, *, tools: list[BoundTool] | None = None, subagents: list[SubAgentPlan] | None = None) -> None:
        """Start a local member's session with crew additions (a lead's delegate tools or native
        sub-agents). Members a pattern does not start this way start on their first message."""
        if name in self._sessions:
            raise RuntimeError(f'member "{name}" already has a session')
        self._sessions[name] = await self._open(name, tools=tools, subagents=subagents)

    async def _open(self, name: str, *, tools: list[BoundTool] | None = None, subagents: list[SubAgentPlan] | None = None) -> MemberSession:
        member = self.member(name)
        spec = member.spec
        if spec.kind == "remote":
            return _RemoteMemberSession(name, self._connections[name])
        session = await self._agents[name].start_session(
            spec.params,
            f"{self.run_id}:{name}",
            prompt_append=spec.overrides.prompt_append,
            tools=tools,
            subagents=subagents,
        )
        return _LocalMemberSession(name, session)

    async def _session(self, name: str) -> MemberSession:
        """The member's session, opened once even when parallel messages reach it at the same time."""
        if name in self._sessions:
            return self._sessions[name]
        pending = self._opening.get(name)
        if pending is not None:
            return await pending
        future: asyncio.Future[MemberSession] = asyncio.get_running_loop().create_future()
        self._opening[name] = future
        try:
            session = await self._open(name)
        except BaseException as error:
            future.set_exception(error)
            future.exception()  # retrieved: the caller re-raises it
            raise
        finally:
            self._opening.pop(name, None)
        self._sessions[name] = session
        future.set_result(session)
        return session

    def _limit_reached(self) -> str | None:
        limits = self.crew.limits
        if limits.max_messages is not None and self._messages >= limits.max_messages:
            return f"the crew's message limit ({limits.max_messages}) is reached"
        if limits.budget_usd is not None and self.cost_usd >= limits.budget_usd:
            return f"the crew's budget ({limits.budget_usd:g} USD) is spent"
        return None

    def _envelope(self, from_: str, to: str, content: str, *, round: int | None = None, visibility: Literal["crew", "private"] = "crew", reply_to: str | None = None) -> Envelope:
        return Envelope(id=str(uuid.uuid4()), from_=from_, to=to, content=content, visibility=visibility, round=round, reply_to=reply_to)

    def _record(self, envelope: Envelope) -> None:
        self.transcript.append(envelope)
        if self._on_event is not None:
            self._on_event(CrewEvent("message", message=envelope))

    async def send(
        self,
        *,
        from_: str,
        to: str,
        content: str,
        round: int | None = None,
        visibility: Literal["crew", "private"] = "crew",
        reply_to: str | None = None,
    ) -> MemberReply:
        """Send a message through the coordinator and wait for the member's reply."""
        limit = self._limit_reached()
        if limit:
            return MemberReply("denied", reason=limit)
        envelope = self._envelope(from_, to, content, round=round, visibility=visibility, reply_to=reply_to)
        self._messages += 1
        before = await self._policy.evaluate("before_message", {"message": envelope}, from_=envelope.from_, to=envelope.to)
        if before.verdict == "deny":
            return MemberReply("denied", reason=before.reason or "denied")
        self._record(envelope)

        session = await self._session(to)
        reply: MemberReply | None = None
        if self._on_event is not None and self.member(to).capabilities.get("streaming", False):
            async for event in session.stream(envelope):
                if event.type == "delta":
                    self._on_event(CrewEvent("delta", member=to, text=event.text))
                else:
                    reply = event.reply
        else:
            reply = await session.send(envelope)
        if reply is None:
            raise RuntimeError(f'member "{to}" ended its stream without a reply')
        return await self._replied(envelope, reply)

    async def _replied(self, envelope: Envelope, reply: MemberReply) -> MemberReply:
        if reply.status != "ok":
            return reply
        self.cost_usd += reply.cost_usd or 0
        answer = self._envelope(envelope.to, envelope.from_, reply.text, visibility=envelope.visibility, reply_to=envelope.id, round=envelope.round)
        after = await self._policy.evaluate("after_message", {"message": envelope, "reply": answer}, from_=answer.from_, to=answer.to)
        if after.verdict == "deny":
            return MemberReply("withheld", reason=after.reason or "withheld")
        self._record(answer)
        return reply

    def delegate_tool(self, from_: str, to: str, guard: Callable[[], str | None] | None = None) -> BoundTool:
        """A tool for `from_` (a lead) that delegates to `to` through the coordinator: the
        coordinated path, for any harness and for remote members."""
        member = self.member(to)

        async def invoke(args: dict[str, Any]) -> str:
            refused = guard() if guard is not None else None
            if refused:
                return message_refused(to, MemberReply("denied", reason=refused))
            reply = await self.send(from_=from_, to=to, content=str(args.get("prompt", "")), visibility="private")
            return reply.text if reply.status == "ok" else message_refused(to, reply)

        parameters = {"type": "object", "properties": {"prompt": {"type": "string", "description": f"The task for {to}."}}, "required": ["prompt"]}
        return BoundTool(to, member.description, parameters, "agent", invoke)

    def native_subagent(self, from_: str, to: str, guard: Callable[[], str | None] | None = None) -> SubAgentPlan:
        """A local delegate for `from_`'s harness to run as a native sub-agent. The returned plan's
        delegation gate runs the same crew guards and delegate events as the coordinated path."""
        member = self.member(to)
        spec = member.spec
        if spec.kind != "local":
            raise ValueError(f'member "{to}" is remote and cannot be a native sub-agent')
        plan = self._agents[to].plan(spec.params, f"{self.run_id}:{to}", prompt_append=spec.overrides.prompt_append)
        delegate = _NativeDelegate(to, plan.policy, plan.params)
        self._native[to] = delegate
        return SubAgentPlan(to, member.description, plan, _Delegation(self, from_, to, delegate, guard))

    async def finish(self, outcome: PatternOutcome) -> CrewResult:
        """Turn the pattern's outcome into the crew's result, asking a judge or a reporter when the crew says so."""
        by, judge, report_by = self.crew.outcome.by, self.crew.outcome.judge, self.crew.outcome.report_by
        if by == "judge":
            text = await self._ask(judge or "", f"{self.input}\n\nJudge the discussion below and give the crew's answer to the question above.\n\n{self._transcript_text()}")
        elif by == "last":
            text = next((m.content for m in reversed(self.transcript) if m.reply_to is not None), outcome.answer or "")
        elif by == "vote":
            text = outcome.decision if outcome.decision is not None else "No decision."
        else:
            text = outcome.answer or ""
        if report_by is not None:
            if outcome.decision is not None:
                decided = f"\n\nThe decision: {outcome.decision}."
            elif outcome.status == "no-decision":
                decided = "\n\nThe crew reached no decision."
            else:
                decided = ""
            text = await self._ask(report_by, f"{self.input}\n\nWrite the crew's final answer for the user.{decided}\n\nThe answer so far:\n{text}\n\n{self._transcript_text()}")
        return CrewResult(outcome.status, text, list(self.transcript), self.cost_usd, outcome.decision, outcome.votes)

    async def _ask(self, member: str, content: str) -> str:
        reply = await self.send(from_="coordinator", to=member, content=content, visibility="private")
        return reply.text if reply.status == "ok" else message_refused(member, reply)

    def _transcript_text(self) -> str:
        return "\n".join(["Transcript:", *(f"- {m.from_} → {m.to}: {m.content}" for m in self.transcript)])

    async def stop_all(self) -> None:
        """Stop every session the run started, in member order."""
        for member in self._owner.members:
            session = self._sessions.get(member.name)
            if session is not None:
                with contextlib.suppress(Exception):
                    await session.stop()
            native = self._native.get(member.name)
            if native is not None:
                await native.stop()


@dataclass
class _Delegation:
    """The delegation gate of one native sub-agent: crew message guards, the delegate's turn events, the transcript."""

    context: CrewContext
    from_: str
    to: str
    delegate: _NativeDelegate
    guard: Callable[[], str | None] | None
    _pending: Envelope | None = field(default=None, init=False)

    async def before(self, task: str) -> GateDecision:
        context = self.context
        limit = (self.guard() if self.guard is not None else None) or context._limit_reached()
        if limit:
            return GateDecision(False, message_refused(self.to, MemberReply("denied", reason=limit)))
        envelope = context._envelope(self.from_, self.to, task, visibility="private")
        context._messages += 1
        decision = await context._policy.evaluate("before_message", {"message": envelope}, from_=envelope.from_, to=envelope.to)
        if decision.verdict == "deny":
            return GateDecision(False, message_refused(self.to, MemberReply("denied", reason=decision.reason or "denied")))
        context._record(envelope)
        refused = await self.delegate.before(task)
        if refused is not None:
            return GateDecision(False, message_refused(self.to, refused))
        self._pending = envelope
        return GateDecision(True)

    async def after(self, task: str, result: str) -> DelegationResult:
        context = self.context
        envelope = self._pending or context._envelope(self.from_, self.to, task, visibility="private")
        self._pending = None
        reply = await context._replied(envelope, await self.delegate.after(task, result))
        if reply.status == "ok":
            return DelegationResult(True, reply.text)
        return DelegationResult(False, message_refused(self.to, reply), reply.reason)


class _LocalMemberSession:
    """A local member: an agent session on its harness."""

    def __init__(self, member: str, session: AgentSession) -> None:
        self.member = member
        self._session = session

    async def send(self, message: Envelope) -> MemberReply:
        if self._session.ended:
            return MemberReply("denied", reason=f"{self.member}'s session has ended")
        result = await self._session.turn(message.content)
        if result.status == "ok":
            return MemberReply("ok", text=result.text or "", cost_usd=result.cost_usd)
        return MemberReply(result.status, reason=result.reason)

    async def stream(self, message: Envelope) -> AsyncIterator[SessionEvent]:
        yield SessionEvent("reply", reply=await self.send(message))

    async def stop(self) -> None:
        await self._session.close()


class _RemoteMemberSession:
    """A remote member: one conversation (context) with the remote agent per run."""

    def __init__(self, member: str, connection: RemoteConnection) -> None:
        self.member = member
        self._connection = connection
        self._context_id: str | None = None

    async def send(self, message: Envelope) -> MemberReply:
        reply = await self._connection.send(message.content, context_id=self._context_id)
        if reply.context_id:
            self._context_id = reply.context_id
        return MemberReply("ok", text=reply.text)

    async def stream(self, message: Envelope) -> AsyncIterator[SessionEvent]:
        async for event in self._connection.stream(message.content, context_id=self._context_id):
            if event.type == "delta":
                yield SessionEvent("delta", text=event.text)
            elif event.reply is not None:
                if event.reply.context_id:
                    self._context_id = event.reply.context_id
                yield SessionEvent("reply", reply=MemberReply("ok", text=event.reply.text))

    async def stop(self) -> None:
        pass


class _NativeDelegate:
    """A delegate the lead's harness runs as a native sub-agent. The harness runs the model; this
    runs the delegate's own session and turn events around each delegation, as an agent session would."""

    def __init__(self, name: str, policy: Policy, params: dict[str, Any]) -> None:
        self._name = name
        self._policy = policy
        self._params = params
        self._state: Literal["new", "open", "refused", "ended"] = "new"

    async def before(self, task: str) -> MemberReply | None:
        if self._state == "new":
            start = await self._policy.evaluate("on_session_start", {"params": self._params})
            self._state = "refused" if start.verdict == "deny" else "open"
            if self._state == "refused":
                return MemberReply("denied", reason=f"on_session_start was denied{f': {start.reason}' if start.reason else ''}")
        if self._state != "open":
            return MemberReply("denied", reason=f"{self._name}'s session has ended")
        before = await self._policy.evaluate("before_turn", {"input": task})
        return MemberReply("denied", reason=before.reason or "denied") if before.verdict == "deny" else None

    async def after(self, task: str, text: str) -> MemberReply:
        response = await self._policy.evaluate("before_response", {"input": task, "response": text})
        after = await self._policy.evaluate("after_turn", {"input": task, "response": text if response.verdict == "allow" else None})
        if after.verdict == "deny":
            self._state = "ended"
        if response.verdict == "deny":
            return MemberReply("withheld", reason=response.reason or "withheld")
        return MemberReply("ok", text=text)

    async def stop(self) -> None:
        if self._state in ("new", "refused"):
            return
        ended = self._state == "ended"
        self._state = "ended"
        await self._policy.evaluate("on_session_end", {"reason": "denied" if ended else "closed"})


__all__ = ["Crew", "CrewContext", "CrewEvent", "CrewMember", "CrewResult", "PatternRegistry", "create_crew", "message_refused"]
