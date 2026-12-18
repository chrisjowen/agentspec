"""The PatternStrategy interface: how one interaction pattern runs a crew."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal, Protocol

from crewcompose import CrewCapability

from ..adapter import HarnessAdapter
from ..errors import UnsupportedIssue
from .types import ResolvedCrew

if TYPE_CHECKING:
    from ..handlers import HandlerRegistry
    from ..human import HumanChannel
    from .context import CrewContext
    from .runtime import CrewMember


@dataclass(slots=True)
class PatternOutcome:
    """What a pattern's run produced, before the crew's `outcome` turns it into the result."""

    status: Literal["ok", "no-decision"]
    #: The lead's answer (orchestrator) or the last word.
    answer: str | None = None
    #: The winning option (committee), or a pattern's verdict (review, human).
    decision: str | None = None
    votes: dict[str, str | None] | None = None
    #: Results kept under distinct keys (parallel's branches, review's draft and critique).
    outputs: dict[str, str] | None = None
    #: The last word's structured output, when the member that gave it declares one (agent/v1 §5.4).
    output: Any = None


@dataclass(frozen=True, slots=True)
class CapabilityRequirement:
    """A capability some members need, given how the crew configured the pattern."""

    capability: CrewCapability
    members: list[str]
    pointer: str
    #: Finishes the sentence "member X lacks <capability>, which ...".
    why: str


@dataclass(slots=True)
class PatternCheck:
    requires: list[CapabilityRequirement] = field(default_factory=list)
    issues: list[UnsupportedIssue] = field(default_factory=list)


class PatternCheckContext(dict[str, HarnessAdapter]):
    """What the host gives a strategy's load-time check: local members' harnesses by member name
    (it is that mapping, as checks written before it expect), the crew's handlers and the host's
    human channel."""

    def __init__(
        self,
        adapters: Mapping[str, HarnessAdapter],
        handlers: HandlerRegistry | None = None,
        human: HumanChannel | None = None,
    ) -> None:
        super().__init__(adapters)
        self.handlers = handlers
        self.human = human

    @property
    def adapters(self) -> Mapping[str, HarnessAdapter]:
        return self


class PatternStrategy(Protocol):
    """The strategy for one interaction pattern.

    A pattern ships a pattern/v1 manifest (the schema of its block, the capabilities it
    requires) in a registry, and its strategy in a pattern package (`crewcompose-pattern-<id>`,
    registered under the `crewcompose.patterns` entry point group). Strategies use only the crew
    context: member sessions, envelopes, crew events and nested patterns, never a harness directly.
    """

    #: The pattern id, as in its manifest.
    id: str
    #: The major version this strategy implements.
    major: int

    def check(self, crew: ResolvedCrew, members: Sequence[CrewMember], adapters: PatternCheckContext) -> PatternCheck:
        """Load-time checks: capabilities the block calls for, and anything else that would fail later.

        `crew` is a view whose `block` is this pattern's block, also when it is nested.
        """
        ...

    async def run(self, context: CrewContext) -> PatternOutcome: ...


#: The former name of PatternStrategy.
PatternRunner = PatternStrategy
