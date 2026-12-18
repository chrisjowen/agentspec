"""Doubles: tools, members and people standing in for the real ones during an eval (EVALS_SPEC.md §3)."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal

from ..adapter import HarnessTurn, SessionPlan, ToolContext, ToolImplementation
from ..capabilities import CAPABILITY_PARTS, Capability, CapabilityMatrix
from ..conditions import holds
from ..crew.types import CrewCapabilities
from ..human import HumanDecision, HumanRequest
from ..policy import ApprovalRequest
from ..tool_binding import to_text
from ..types import ResolvedAgent
from .types import Double, HumanAnswer


class DoubleFailure(Exception):
    """A tool double that answered with `fails`, or no double that matched: the call fails with this."""


@dataclass(frozen=True, slots=True)
class Answer:
    """What a double says for a call: a value (`returns`), a failure (`fails`), or "use the real thing" (`live`)."""

    kind: Literal["returns", "fails", "live"]
    value: Any = None
    message: str = ""


def answer(double: Double, scope: dict[str, Any], what: str) -> Answer:
    """The answer of the first entry whose `when` holds over `scope` (EVALS_SPEC.md §3)."""
    for entry in double if isinstance(double, list) else [double]:
        if entry.get("when") is not None and not holds(entry["when"], scope):
            continue
        if entry.get("live") is True:
            return Answer("live")
        if entry.get("fails") is not None:
            return Answer("fails", message=str(entry["fails"]))
        return Answer("returns", entry.get("returns"))
    return Answer("fails", message=f"no double matched for {what}")


def is_live(double: Double | None) -> bool:
    """Whether a double is the `live` opt-in (only an unconditional `{ live: true }` is)."""
    return isinstance(double, dict) and double.get("live") is True


def tool_double(name: str, double: Double | None) -> ToolImplementation:
    """A tool implementation answering from a double, or failing when the tool has none."""

    def call(args: dict[str, Any], _context: ToolContext) -> Any:
        if double is None:
            raise DoubleFailure(f'no double for tool "{name}"')
        result = answer(double, {"args": args}, f'tool "{name}"')
        if result.kind == "fails":
            raise DoubleFailure(result.message)
        if result.kind == "live":
            raise DoubleFailure(f'tool "{name}" has a conditional live double; live must be unconditional')
        return result.value

    return call


class HumanScript:
    """Answers from `fixtures.human`, in order; once they run out, the person declines.

    `approve` answers a guard's `ask`; the script is also a human channel (`ask`), for the
    human@1 pattern.
    """

    def __init__(self, answers: list[HumanAnswer] | None = None) -> None:
        self._answers = list(answers or [])
        #: The questions put to the person, in order.
        self.asked: list[str] = []

    def _next(self) -> dict[str, Any]:
        following = (
            self._answers.pop(0)
            if self._answers
            else {"verdict": "deny", "reason": "the eval script has no more answers"}
        )
        return {"verdict": following} if isinstance(following, str) else following

    def approve(self, request: ApprovalRequest) -> bool:
        """For a guard's `ask`: `approve` allows; anything else declines."""
        event = request.event
        self.asked.append(f"{event.name}:{event.tool}" if event.tool is not None else event.name)
        return self._next().get("verdict") == "approve"

    async def ask(self, request: HumanRequest) -> HumanDecision:
        """For the human@1 pattern (and crew/v2 `human` gates)."""
        self.asked.append(request.question)
        following = self._next()
        return HumanDecision(
            following["verdict"], following.get("reason"), following.get("instructions"), following.get("data")
        )

    @property
    def channel(self) -> HumanScript:
        """The script as a human channel."""
        return self


_NATIVE = Capability("native", "Answered by an eval double.")
_EVERYTHING: CrewCapabilities = {
    "native_subagents": False,
    "parallel_sessions": True,
    "structured_output": False,
    "streaming": False,
    "cost_reporting": True,
}


class _MemberDoubleSession:
    def __init__(self, member: str, double: Double) -> None:
        self._member = member
        self._double = double

    async def send(self, text: str) -> HarnessTurn:
        result = answer(self._double, {"message": {"to": self._member, "content": text}}, f'member "{self._member}"')
        if result.kind == "fails":
            raise DoubleFailure(result.message)
        if result.kind == "live":
            raise DoubleFailure(f'member "{self._member}" cannot be live inside a double')
        return HarnessTurn(to_text(result.value), cost_usd=0)

    async def close(self) -> None:
        pass


class MemberDoubleAdapter:
    """A harness whose every session answers from a member's double, for eval cases that stand a
    crew member in (EVALS_SPEC.md §3). The double's `when` sees `{ message: { to, content } }`."""

    id = "eval-double"
    capabilities: CapabilityMatrix = dict.fromkeys(CAPABILITY_PARTS, _NATIVE)
    crew = _EVERYTHING

    def __init__(self, member: str, double: Double) -> None:
        self.member = member
        self.double = double

    def prepare(self, agent: ResolvedAgent) -> None:
        pass

    async def create_session(self, plan: SessionPlan) -> _MemberDoubleSession:
        return _MemberDoubleSession(self.member, self.double)


def member_double_adapter(member: str, double: Double) -> MemberDoubleAdapter:
    """A harness answering every session from a member's double."""
    return MemberDoubleAdapter(member, double)
