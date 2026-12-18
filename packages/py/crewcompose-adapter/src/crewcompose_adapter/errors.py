"""Errors raised while loading, binding or running an agent."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from crewcompose import Diagnostic


class AgentLoadError(Exception):
    """The agent file is invalid, or a reference could not be resolved: nothing is loaded."""

    def __init__(self, file: str | None, diagnostics: list[Diagnostic]) -> None:
        where = file or "agent"
        lines = []
        for d in diagnostics:
            at = f"{where}:{d.line}:{d.column or 1}" if d.line is not None else where
            lines.append(f"{at}: [{d.code}] {d.pointer or '/'}: {d.message}")
        super().__init__(f"cannot load {where}:\n" + "\n".join(lines))
        self.file = file
        self.diagnostics = diagnostics


@dataclass(frozen=True, slots=True)
class UnsupportedIssue:
    """One part of an agent that a harness cannot carry."""

    #: Capability key, e.g. `mcp.remote` or `guards.ask`.
    part: str
    #: JSON Pointer into the agent document.
    pointer: str
    message: str
    #: A stable code for the refusal, e.g. `limit-unsupported`.
    code: str | None = None


class UnsupportedFeatureError(Exception):
    """The agent uses parts this harness cannot map. Raised instead of dropping parts silently; lists every problem."""

    def __init__(self, harness: str, issues: list[UnsupportedIssue], subject: str = "this agent") -> None:
        """`subject` names what cannot run: an agent by default, or a crew."""
        body = "\n".join(
            f"- {f'[{i.code}] ' if i.code else ''}{i.part} at {i.pointer or '/'}: {i.message}" for i in issues
        )
        super().__init__(f"{harness} cannot run {subject}:\n{body}")
        self.harness = harness
        self.issues = issues


class BindingError(Exception):
    """The host did not supply something the agent needs: a tool implementation, a handler, a secret or a model."""


class ParamsError(Exception):
    """Supplied params do not satisfy the agent's `params` schemas."""

    def __init__(self, problems: list[str]) -> None:
        super().__init__("invalid params:\n" + "\n".join(f"- {p}" for p in problems))
        self.problems = problems


class SessionDeniedError(Exception):
    """A guard denied an event that stops the session from starting or continuing."""

    def __init__(self, event: str, reason: str | None) -> None:
        super().__init__(f"{event} was denied" + (f": {reason}" if reason else ""))
        self.event = event
        self.reason = reason


class MemoryScopeError(Exception):
    """A memory was asked for outside its scope: the identity it needs is missing, or a provider answered from another scope."""

    def __init__(self, memory: str, message: str) -> None:
        super().__init__(f'memory "{memory}": {message}')
        self.memory = memory


class SessionResumeError(Exception):
    """A stored session cannot be resumed: it ended, it belongs to another agent, or the agent file or lock changed since."""

    def __init__(self, session_id: str, message: str) -> None:
        super().__init__(f"cannot resume session {session_id}: {message}")
        self.session_id = session_id


class CrewLimitError(Exception):
    """A crew run hit one of its `limits`: the timeout. (Message and budget limits deny messages instead.)"""

    def __init__(self, limit: Literal["timeout"], message: str) -> None:
        super().__init__(message)
        self.limit = limit


class MediaError(Exception):
    """A message part is outside what the agent's `io` declares (agent/v1 §5.5), or cannot be
    carried: a turn's input, a tool result, or a URL part with no host to fetch it. Nothing is
    sent; media is never dropped silently."""

    def __init__(self, problems: list[str]) -> None:
        super().__init__(
            problems[0] if len(problems) == 1 else "media refused:\n" + "\n".join(f"- {p}" for p in problems)
        )
        self.problems = problems
