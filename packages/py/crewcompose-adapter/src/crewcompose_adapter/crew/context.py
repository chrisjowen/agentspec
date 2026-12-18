"""What a pattern strategy works with during one run: messages through the coordinator, events and nested patterns."""

from __future__ import annotations

import asyncio
import contextlib
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal

from ..adapter import UNSET, BoundTool, HarnessAdapter, SubAgentPlan
from ..handlers import HandlerRegistry, SessionParent
from ..human import HumanChannel
from ..policy import Decision, Policy
from ..remote import RemoteConnection
from ..runtime import Agent
from ..tools import text_tool
from .compose import unit_of, view_of
from .sessions import Delegation, LocalMemberSession, NativeDelegate, RemoteMemberSession, message_refused, reply_events
from .strategy import PatternOutcome, PatternStrategy
from .types import Attachment, CrewEvent, CrewMember, CrewResult, Envelope, MemberReply, MemberSession, ResolvedCrew

if TYPE_CHECKING:
    from .runtime import Crew


@dataclass(slots=True)
class CrewRun:
    """What every context of one run shares, nested patterns' included: the transcript, the counters and the connections."""

    owner: Crew
    run_id: str
    policy: Policy
    agents: dict[str, Agent]
    connections: dict[str, RemoteConnection]
    #: The strategy for each pattern the crew runs, by `<id>@<major>`.
    strategies: dict[str, PatternStrategy]
    handlers: HandlerRegistry
    human: HumanChannel | None
    on_event: Callable[[CrewEvent], None] | None
    transcript: list[Envelope] = field(default_factory=list)
    messages: int = 0
    cost_usd: float = 0.0
    #: Nested pattern runs started so far, which name their contexts' sessions.
    nested_runs: int = 0


class CrewContext:
    """What a pattern strategy works with during one run.

    Every message goes through `send`, which runs the crew's guards and hooks, records the
    transcript, enforces the limits and starts member sessions as they are first needed. A
    nested pattern runs in a child context: the same run, its own block and input, and its own
    member sessions.
    """

    def __init__(self, run: CrewRun, crew: ResolvedCrew, input: str, scope: str = "") -> None:
        self.crew = crew
        self.run_id = run.run_id
        self.input = input
        self._run = run
        #: Added to session ids, so a member's sessions in nested runs are told apart.
        self._scope = scope
        self._sessions: dict[str, MemberSession] = {}
        self._opening: dict[str, asyncio.Future[MemberSession]] = {}
        self._native: dict[str, NativeDelegate] = {}

    @property
    def transcript(self) -> list[Envelope]:
        """Every message of the run so far, nested patterns' included."""
        return self._run.transcript

    @property
    def cost_usd(self) -> float:
        """Spend reported by members so far."""
        return self._run.cost_usd

    @property
    def block(self) -> dict[str, Any]:
        """The pattern's block as written in the crew file."""
        return self.crew.block if isinstance(self.crew.block, dict) else {}

    @property
    def members(self) -> list[CrewMember]:
        return self._run.owner.members

    @property
    def handlers(self) -> HandlerRegistry:
        """The crew's handlers (for gate handlers a pattern names)."""
        return self._run.handlers

    @property
    def human(self) -> HumanChannel | None:
        """The host's channel to a person, when it has one."""
        return self._run.human

    def harness(self, name: str) -> HarnessAdapter | None:
        """The harness a local member runs on."""
        return self._run.owner.adapter(name)

    def member(self, name: str) -> CrewMember:
        member = next((m for m in self._run.owner.members if m.name == name), None)
        if member is None:
            raise KeyError(f'crew "{self.crew.name}" has no member "{name}"')
        return member

    async def emit(
        self, event: str, data: dict[str, Any] | None = None, *, from_: str | None = None, to: str | None = None
    ) -> Decision:
        """Fire a crew event (`on_round_end`, `before_vote` or one of the pattern's own) and return the guards' decision."""
        return await self._run.policy.evaluate(event, data or {}, from_=from_, to=to)

    def visible_to(self, member: str) -> list[Envelope]:
        """The messages `member` may be shown now, by its `overrides.visibility`."""
        visibility = self.member(member).spec.overrides.visibility
        if visibility == "none":
            return []
        return [
            m
            for m in self.transcript
            if m.from_ == member or m.to == member or (visibility == "transcript" and m.visibility == "crew")
        ]

    async def run_nested(self, spec: dict[str, Any], input: str) -> PatternOutcome:
        """Run a nested pattern (composition) on an input: its strategy, in a child context whose
        sessions end when it does. `spec` is the nested pattern as written: `{ pattern, <block> }`."""
        view = view_of(self.crew, spec)
        strategy = self._run.strategies.get(f"{view.pattern.id}@{int(view.pattern.version.split('.')[0])}")
        if strategy is None:
            raise KeyError(f"no strategy for nested pattern {view.pattern.ref}")
        self._run.nested_runs += 1
        child = CrewContext(self._run, view, input, f"{self._scope}:{self._run.nested_runs}")
        try:
            return await strategy.run(child)
        finally:
            await child.stop_all()

    async def run_unit(
        self, value: Any, input: str, *, round: int | None = None, visibility: Literal["crew", "private"] = "crew"
    ) -> PatternOutcome:
        """Run one unit of a composite pattern on an input: its own fresh child context sends a
        member the input (from the coordinator) and its answer is the outcome, or a nested
        pattern runs with `run_nested` — either way the unit starts with no standing memory of a
        previous call, since a composite pattern that calls this more than once (loop@1, human@1)
        rebuilds the context it needs into `input` itself."""
        unit = unit_of(value)
        if unit is None:
            raise ValueError(f"not a member or a nested pattern: {value!r}")
        if unit.nested is not None:
            return await self.run_nested(unit.nested, input)
        assert unit.member is not None
        self._run.nested_runs += 1
        child = CrewContext(self._run, self.crew, input, f"{self._scope}:{self._run.nested_runs}")
        try:
            reply = await child.send(
                from_="coordinator", to=unit.member, content=input, round=round, visibility=visibility
            )
            if reply.status == "ok":
                return PatternOutcome(
                    "ok", answer=reply.text, output=reply.output if reply.output is not UNSET else None
                )
            return PatternOutcome("no-decision", answer=message_refused(unit.member, reply))
        finally:
            await child.stop_all()

    async def start(
        self, name: str, *, tools: list[BoundTool] | None = None, subagents: list[SubAgentPlan] | None = None
    ) -> None:
        """Start a local member's session with crew additions (a lead's delegate tools or native
        sub-agents). Members a pattern does not start this way start on their first message."""
        if name in self._sessions:
            raise RuntimeError(f'member "{name}" already has a session')
        self._sessions[name] = await self._open(name, tools=tools, subagents=subagents)

    async def _open(
        self, name: str, *, tools: list[BoundTool] | None = None, subagents: list[SubAgentPlan] | None = None
    ) -> MemberSession:
        member = self.member(name)
        spec = member.spec
        if spec.kind == "remote":
            return RemoteMemberSession(name, self._run.connections[name])
        session = await self._run.agents[name].start_session(
            spec.params,
            f"{self.run_id}:{name}{self._scope}",
            identity={"crew": self.run_id},
            prompt_append=spec.overrides.prompt_append,
            tools=tools,
            subagents=subagents,
            parent=SessionParent(self.run_id),
            limits=spec.overrides.limits,
            boundaries=[spec.overrides.workspace] if spec.overrides.workspace is not None else None,
            cwd=spec.overrides.workspace.cwd if spec.overrides.workspace is not None else None,
        )
        return LocalMemberSession(name, session)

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
        if limits.max_messages is not None and self._run.messages >= limits.max_messages:
            return f"the crew's message limit ({limits.max_messages}) is reached"
        if limits.budget_usd is not None and self._run.cost_usd >= limits.budget_usd:
            return f"the crew's budget ({limits.budget_usd:g} USD) is spent"
        return None

    def _envelope(
        self,
        from_: str,
        to: str,
        content: str,
        *,
        round: int | None = None,
        visibility: Literal["crew", "private"] = "crew",
        reply_to: str | None = None,
        attachments: list[Attachment] | None = None,
    ) -> Envelope:
        return Envelope(
            id=str(uuid.uuid4()),
            from_=from_,
            to=to,
            content=content,
            visibility=visibility,
            round=round,
            attachments=list(attachments or []),
            reply_to=reply_to,
        )

    def _record(self, envelope: Envelope) -> None:
        self._run.transcript.append(envelope)
        if self._run.on_event is not None:
            self._run.on_event(CrewEvent("message", message=envelope))

    async def send(
        self,
        *,
        from_: str,
        to: str,
        content: str,
        round: int | None = None,
        visibility: Literal["crew", "private"] = "crew",
        reply_to: str | None = None,
        attachments: list[Attachment] | None = None,
    ) -> MemberReply:
        """Send a message through the coordinator and wait for the member's reply. ``attachments``
        reach the recipient as file parts after the text (crew/v1 §8)."""
        limit = self._limit_reached()
        if limit:
            return MemberReply("denied", reason=limit)
        envelope = self._envelope(
            from_, to, content, round=round, visibility=visibility, reply_to=reply_to, attachments=attachments
        )
        self._run.messages += 1
        before = await self._run.policy.evaluate(
            "before_message", {"message": envelope}, from_=envelope.from_, to=envelope.to
        )
        if before.verdict == "deny":
            return MemberReply("denied", reason=before.reason or "denied")
        self._record(envelope)

        session = await self._session(to)
        reply: MemberReply | None = None
        on_event = self._run.on_event
        if on_event is not None and self.member(to).capabilities.get("streaming", False):
            async for event in session.stream(envelope):
                if event.type == "reply":
                    reply = event.reply
                else:
                    on_event(CrewEvent(event.type, member=to, text=event.text, output=event.output, ui=event.ui))
        else:
            reply = await session.send(envelope)
            # Without streaming the answer's typed output and ui tree still reach the host, before the reply.
            if on_event is not None:
                for event in reply_events(reply)[:-1]:
                    on_event(CrewEvent(event.type, member=to, output=event.output, ui=event.ui))
        if reply is None:
            raise RuntimeError(f'member "{to}" ended its stream without a reply')
        return await self._replied(envelope, reply)

    async def _replied(self, envelope: Envelope, reply: MemberReply) -> MemberReply:
        # What a reply cost (even a withheld one) counts against the crew's budget (§7.5).
        self._run.cost_usd += reply.cost_usd or 0
        if reply.status != "ok":
            return reply
        answer = self._envelope(
            envelope.to,
            envelope.from_,
            reply.text,
            visibility=envelope.visibility,
            reply_to=envelope.id,
            round=envelope.round,
            attachments=reply.attachments,
        )
        # The coordinator records a member's model switches on its answer (crew/v1 §10).
        if reply.switches:
            answer.switches = reply.switches
        # A native delegate's own usage, when the harness can attribute it, is recorded the same way (§12).
        answer.reported_cost_usd = reply.reported_cost_usd
        after = await self._run.policy.evaluate(
            "after_message", {"message": envelope, "reply": answer}, from_=answer.from_, to=answer.to
        )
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

        parameters = {
            "type": "object",
            "properties": {"prompt": {"type": "string", "description": f"The task for {to}."}},
            "required": ["prompt"],
        }
        return text_tool(to, member.description, parameters, "agent", invoke)

    def native_subagent(self, from_: str, to: str, guard: Callable[[], str | None] | None = None) -> SubAgentPlan:
        """A local delegate for `from_`'s harness to run as a native sub-agent. The returned plan's
        delegation gate runs the same crew guards and delegate events as the coordinated path, and
        stores the delegate's session and each delegation as a turn, as a coordinated member's are.

        The delegate always produces its declared output through the emulated `respond` tool, even
        when its own adapter declares `output.json`/`output.ui` native: the delegation gate's
        `after` only carries text back from the harness's native-sub-agent interception point, so
        there is no channel for a native structured value to reach validation."""
        member = self.member(to)
        spec = member.spec
        if spec.kind != "local":
            raise ValueError(f'member "{to}" is remote and cannot be a native sub-agent')
        agent = self._run.agents[to]
        output = agent.session_output(support="emulated")
        native = agent.delegate(
            spec.params,
            f"{self.run_id}:{to}{self._scope}",
            identity={"crew": self.run_id},
            prompt_append=spec.overrides.prompt_append,
            parent=SessionParent(self.run_id),
            limits=spec.overrides.limits,
            boundaries=[spec.overrides.workspace] if spec.overrides.workspace is not None else None,
            cwd=spec.overrides.workspace.cwd if spec.overrides.workspace is not None else None,
            output=output,
        )
        reports_usage = self._run.agents[from_].adapter.crew.get("delegate_usage_reporting", False)
        delegate = NativeDelegate(to, native, reports_usage, output)
        self._native[to] = delegate
        return SubAgentPlan(to, member.description, native.plan, Delegation(self, from_, to, delegate, guard))

    async def finish(self, outcome: PatternOutcome) -> CrewResult:
        """Turn the pattern's outcome into the crew's result, asking a judge or a reporter when the crew says so."""
        by, judge, report_by = self.crew.outcome.by, self.crew.outcome.judge, self.crew.outcome.report_by
        if by == "judge":
            text = await self._ask(
                judge or "",
                f"{self.input}\n\nJudge the discussion below and give the crew's answer to the question above.\n\n{self._transcript_text()}",
            )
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
            text = await self._ask(
                report_by,
                f"{self.input}\n\nWrite the crew's final answer for the user.{decided}\n\nThe answer so far:\n{text}\n\n{self._transcript_text()}",
            )
        return CrewResult(
            outcome.status, text, list(self.transcript), self.cost_usd, outcome.decision, outcome.votes, outcome.outputs
        )

    async def _ask(self, member: str, content: str) -> str:
        reply = await self.send(from_="coordinator", to=member, content=content, visibility="private")
        return reply.text if reply.status == "ok" else message_refused(member, reply)

    def _transcript_text(self) -> str:
        return "\n".join(["Transcript:", *(f"- {m.from_} → {m.to}: {m.content}" for m in self.transcript)])

    async def stop_all(self) -> None:
        """Stop every session this context started, in member order."""
        for member in self._run.owner.members:
            session = self._sessions.get(member.name)
            if session is not None:
                with contextlib.suppress(Exception):
                    await session.stop()
            native = self._native.get(member.name)
            if native is not None:
                await native.stop()
