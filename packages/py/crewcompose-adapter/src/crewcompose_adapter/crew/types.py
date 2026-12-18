"""The harness-neutral shape of a crew after loading, and what patterns see of its members."""

from __future__ import annotations

from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from typing import Any, Literal, NotRequired, Protocol, TypedDict

from crewcompose import EnvironmentNeed, LimitCap, Lock, OutcomeKind, PatternInfo, SecretNeed

from ..adapter import UNSET
from ..fallback import ModelSwitch
from ..types import HandlerEntry, RemoteSpec, ResolvedAgent, SessionPolicy, WorkspaceSpec
from ..ui import UiEvent


class CrewCapabilities(TypedDict):
    """What a member's harness (or remote agent) can do for a crew.

    Patterns read these to choose a native path or to refuse a crew at load time; nothing
    degrades silently.

    `delegate_usage_reporting` (optional; not one of `crewcompose`'s crew capability rows) is
    whether the harness can attribute a native sub-agent's own usage separately from the
    lead's total turn. Absent or `False`: a native delegate's own usage is unknown, and a
    member with its own `limits` cannot be delegated natively (CREW_SPEC.md §12).
    """

    native_subagents: bool
    parallel_sessions: bool
    structured_output: bool
    streaming: bool
    cost_reporting: bool
    delegate_usage_reporting: NotRequired[bool]


#: No crew capabilities at all.
NO_CREW_CAPABILITIES: CrewCapabilities = {
    "native_subagents": False,
    "parallel_sessions": False,
    "structured_output": False,
    "streaming": False,
    "cost_reporting": False,
}


@dataclass(frozen=True, slots=True)
class Attachment:
    """Something attached to a message: a name, a media type and the content (text, or base64 for binary data)."""

    name: str
    media_type: str
    content: str


@dataclass(slots=True)
class Envelope:
    """One message between crew parties.

    Every message passes through the coordinator, which runs the crew's guards and hooks on
    it, records it in the transcript and enforces the limits.
    """

    id: str
    #: A member name, `coordinator` or `user`.
    from_: str
    #: A member name, `coordinator` or `user`.
    to: str
    content: str
    #: `crew`: members may be shown it in their transcript. `private`: only its sender and recipient.
    visibility: Literal["crew", "private"] = "crew"
    #: The pattern's round, when it has rounds.
    round: int | None = None
    attachments: list[Attachment] = field(default_factory=list)
    #: The message this one answers.
    reply_to: str | None = None
    #: Model switches the answering member's session made for this answer (agent/v1 §5.6).
    switches: list[ModelSwitch] | None = None
    #: A native delegate's own usage, informational only (§12): None when the harness cannot attribute it.
    reported_cost_usd: float | None = None


@dataclass(frozen=True, slots=True)
class MemberReply:
    """A member's answer to one message: `ok` with its text, or a reason otherwise.

    `denied`/`withheld` when the crew's or the member's own guards stopped the message or its
    answer, or the answer did not match the member's declared output; `limit-exceeded` when one
    of the member's limits ended its turn (agent/v1 §7.5); `failed` when its model failed past
    fallback (§5.6).
    """

    status: Literal["ok", "denied", "withheld", "limit-exceeded", "failed"]
    text: str = ""
    reason: str | None = None
    #: What the reply cost, even a withheld one: counts against the crew's budget (§7.5).
    cost_usd: float | None = None
    #: The member's validated structured output (its declared `output`, or a remote agent's data part).
    #: `UNSET` (the default) when the member gave no output at all; `None` is a legitimate JSON `null`.
    output: Any = UNSET
    #: The member's ui@1 tree, as the `ui` event.
    ui: UiEvent | None = None
    #: A native delegate's own usage, informational only: never added to the crew's budget.
    reported_cost_usd: float | None = None
    #: Model switches the member's session made for this answer (`ok` replies).
    switches: list[ModelSwitch] | None = None
    #: The file parts of an `ok` answer, as attachments.
    attachments: list[Attachment] = field(default_factory=list)


@dataclass(frozen=True, slots=True)
class SessionEvent:
    """What a member session streams while it answers: `delta` text as it comes, then the typed
    `output` and the `ui` tree (ui@1) when the answer has them, then the `reply`."""

    type: Literal["delta", "output", "ui", "reply"]
    text: str = ""
    reply: MemberReply | None = None
    output: Any = None
    ui: UiEvent | None = None


class MemberSession(Protocol):
    """The session handle: one running conversation with a member, local (an agent on a harness)
    or remote (an A2A, MCP or HTTP agent). Patterns see only this."""

    member: str

    async def send(self, message: Envelope) -> MemberReply:
        """Deliver one message and wait for the answer."""
        ...

    def stream(self, message: Envelope) -> AsyncIterator[SessionEvent]:
        """Deliver one message and stream the answer. Without streaming this yields only the final reply."""
        ...

    async def stop(self) -> None:
        """End the session."""
        ...


@dataclass(slots=True)
class MemberOverrides:
    """The crew-side settings of a member."""

    visibility: Literal["transcript", "own", "none"] = "transcript"
    prompt_append: str | None = None
    #: Narrows the member's workspace for this crew (crew/v1 §4); intersected with the agent's own.
    workspace: WorkspaceSpec | None = None
    #: `overrides.limits`: tighter caps for the member's sessions.
    limits: dict[LimitCap, float] | None = None


@dataclass(slots=True)
class LocalMemberSpec:
    """A member that is an agent/v1 file, run on a harness adapter."""

    name: str
    #: What the member is for, as the lead and the other members see it.
    description: str
    overrides: MemberOverrides
    #: The `agent:` reference as written.
    ref: str
    agent: ResolvedAgent
    params: dict[str, Any] = field(default_factory=dict)
    role: str | None = None
    kind: Literal["local"] = "local"


@dataclass(slots=True)
class RemoteMemberSpec:
    """A member someone else runs."""

    name: str
    description: str
    overrides: MemberOverrides
    remote: RemoteSpec
    role: str | None = None
    kind: Literal["remote"] = "remote"


MemberSpec = LocalMemberSpec | RemoteMemberSpec


@dataclass(slots=True)
class OutcomeSpec:
    by: OutcomeKind
    #: For `judge:<member>`.
    judge: str | None = None
    report_by: str | None = None


@dataclass(slots=True)
class LimitsSpec:
    max_rounds: int | None = None
    max_messages: int | None = None
    timeout_ms: int | None = None
    budget_usd: float | None = None


@dataclass(slots=True)
class ResolvedCrew:
    """A crew/v1 file after validation and resolution: the pattern's manifest read, every local
    member loaded and held to its lock."""

    name: str
    pattern: PatternInfo
    #: The pattern's block (None when the crew has none).
    block: Any
    #: In declaration order.
    members: list[MemberSpec]
    outcome: OutcomeSpec
    limits: LimitsSpec
    hooks: dict[str, list[HandlerEntry]]
    guards: dict[str, list[HandlerEntry]]
    #: The crew events hooks and guards may use: the core ones plus the patterns'.
    events: list[str]
    path: str | None = None
    #: The patterns nested in the pattern's block (composition), by reference as written.
    nested: dict[str, PatternInfo] | None = None
    version: str | None = None
    description: str | None = None
    lock: Lock | None = None
    #: The crew's `session:` block: whether its members' sessions must be kept in a durable store.
    session: SessionPolicy | None = None
    #: True when the crew file declares its secrets.
    secrets_declared: bool = False
    #: The secrets and environment values the crew file itself uses (crew/v1 §13).
    secrets: dict[str, SecretNeed] = field(default_factory=dict)
    environment: dict[str, EnvironmentNeed] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class CrewEvent:
    """What a run streams to `on_event`: each delivered `message`, `delta` text as streaming members
    produce it, and members' typed `output` and ui@1 trees (`ui`)."""

    type: Literal["message", "delta", "output", "ui"]
    message: Envelope | None = None
    member: str | None = None
    text: str = ""
    output: Any = None
    ui: UiEvent | None = None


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
    #: Results the pattern kept under distinct keys (parallel's branches, review's draft and critique).
    outputs: dict[str, str] | None = None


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
