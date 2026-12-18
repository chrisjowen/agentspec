"""Model fallback (agent/v1 §5.6): what a session switches to when its model fails."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal, TypeAlias, get_args

from .errors import BindingError

if TYPE_CHECKING:
    from .policy import Policy
    from .types import ModelPreferences, Reasoning

ModelErrorClass: TypeAlias = Literal[
    "unavailable", "overloaded", "rate_limited", "context_exceeded", "refused", "timeout", "invalid_output"
]

#: The failure classes adapters map provider errors onto (agent/v1 §5.6).
MODEL_ERROR_CLASSES: tuple[ModelErrorClass, ...] = get_args(ModelErrorClass)


class ModelError(Exception):
    """A model call failed with one of the MODEL_ERROR_CLASSES. Adapters raise it; the runtime decides what happens next."""

    def __init__(self, error_class: ModelErrorClass, message: str | None = None) -> None:
        super().__init__(message or f"the model failed: {error_class}")
        self.error_class = error_class


@dataclass(slots=True)
class FallbackRule:
    """One `model.fallback` rule, parsed."""

    on: list[ModelErrorClass]
    to: list[str]
    after: int = 0
    reasoning: Reasoning | None = None
    min_context: int | None = None


def parse_fallback_rule(raw: dict[str, Any], tokens: Callable[[int | str], int]) -> FallbackRule:
    """Parse one validated `model.fallback` rule."""
    return FallbackRule(
        on=list(raw["on"]),
        to=[str(family) for family in raw["to"]],
        after=raw["after"] if isinstance(raw.get("after"), int) else 0,
        reasoning=raw["reasoning"] if isinstance(raw.get("reasoning"), str) else None,
        min_context=tokens(raw["min_context"]) if raw.get("min_context") is not None else None,
    )


@dataclass(frozen=True, slots=True)
class ModelCandidate:
    """A family the runtime may switch to, with what it must carry."""

    family: str
    #: The agent has tools, so the model must call them.
    tools: bool
    reasoning: Reasoning | None = None
    min_context: int | None = None


#: Whether the harness can serve a candidate with everything it must carry.
Serves: TypeAlias = Callable[[ModelCandidate], bool]


@dataclass(frozen=True, slots=True)
class ModelSwitch:
    """A recorded switch: visible on the turn's result and the session (§5.6)."""

    from_: str
    to: str
    reason: ModelErrorClass


@dataclass(frozen=True, slots=True)
class FallbackDecision:
    """What follows a failed model call: `retry` the current model, `switch` to `to`, or `fail` with `error`."""

    action: Literal["retry", "switch", "fail"]
    to: ModelCandidate | None = None
    error: ModelError | None = None


def check_fallback(harness: str, prefs: ModelPreferences | None, tools: bool, serves: Serves) -> None:
    """Every fallback rule with a non-empty `to` must have a family the harness can serve (checked when the agent loads)."""
    for i, rule in enumerate((prefs.fallback if prefs is not None else None) or []):
        if not rule.to:
            continue
        if not any(serves(_candidate(prefs, rule, family, tools)) for family in rule.to):
            raise BindingError(f"{harness} can serve none of the families of model.fallback[{i}]: {', '.join(rule.to)}")


def _candidate(prefs: ModelPreferences | None, rule: FallbackRule, family: str, tools: bool) -> ModelCandidate:
    return ModelCandidate(
        family,
        tools,
        rule.reasoning if rule.reasoning is not None else (prefs.reasoning if prefs is not None else None),
        rule.min_context if rule.min_context is not None else (prefs.min_context if prefs is not None else None),
    )


@dataclass
class ModelFallback:
    """A session's model fallback (§5.6).

    The adapter reports a failed model call; this finds the first rule for its class, retries
    the current model `after` times, then picks the next family the harness can serve, after
    `on_model_switch` allows it. A family is used at most once per turn, so fallback never
    loops. A switch lasts for the rest of the session.
    """

    prefs: ModelPreferences | None
    policy: Policy
    #: The agent has tools, so candidates must call them.
    tools: bool
    #: The family in use: adapters set it when the session starts, and a switch changes it.
    current: str | None = None
    #: Every switch in the session, in order.
    switches: list[ModelSwitch] = field(default_factory=list)
    _turn_switches: int = 0
    #: Consecutive-failure count per rule (keyed by index into `prefs.fallback`), so one rule's retries never borrow another's budget.
    _retries: dict[int, int] = field(default_factory=dict)
    _tried: set[str] = field(default_factory=set)

    def begin_turn(self) -> None:
        """Start a turn: retries and the families tried so far start again."""
        self._turn_switches = len(self.switches)
        self._retries = {}
        self._tried = {self.current} if self.current is not None else set()

    @property
    def turn_switches(self) -> list[ModelSwitch]:
        """The switches made in the current turn."""
        return self.switches[self._turn_switches :]

    def succeeded(self) -> None:
        """A model call succeeded: every rule's retry count starts again."""
        self._retries = {}

    async def failed(self, error: ModelError, serves: Serves) -> FallbackDecision:
        """Decide what follows a failed model call."""
        rules = (self.prefs.fallback if self.prefs is not None else None) or []
        index, rule = next(((i, r) for i, r in enumerate(rules) if error.error_class in r.on), (-1, None))
        if rule is None:
            return FallbackDecision("fail", error=error)
        retries = self._retries.get(index, 0)
        if retries < rule.after:
            self._retries[index] = retries + 1
            return FallbackDecision("retry")
        for family in rule.to:
            if family in self._tried:
                continue
            candidate = _candidate(self.prefs, rule, family, self.tools)
            if not serves(candidate):
                continue
            self._tried.add(family)
            from_ = self.current if self.current is not None else "unknown"
            decision = await self.policy.evaluate(
                "on_model_switch", {"from": from_, "to": family, "reason": error.error_class}
            )
            if decision.verdict == "deny":
                return FallbackDecision("fail", error=error)
            self.switches.append(ModelSwitch(from_, family, error.error_class))
            self.current = family
            self._retries.pop(index, None)
            return FallbackDecision("switch", to=candidate)
        return FallbackDecision("fail", error=error)
