"""The shapes Kest exchanges with the rest of crewcompose: the event a hook, guard or gate sees, and the
verdicts a guard or gate decider returns."""

from __future__ import annotations

import dataclasses
import hashlib
import json
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any, Literal, TypeAlias

from .settings import MATCH_KEYS

Verdict: TypeAlias = Literal["allow", "deny", "ask"]
GateVerdict: TypeAlias = Literal["approve", "fix", "deny", "ask"]


def glob_match(glob: str, name: str) -> bool:
    """Hook and guard `match:` globs: `*` is any run of characters, `?` exactly one, everything else itself."""
    pattern = "".join(".*" if ch == "*" else "." if ch == "?" else re.escape(ch) for ch in glob)
    return re.fullmatch(pattern, name, flags=re.DOTALL) is not None


def plain(value: Any) -> Any:
    """`value` as JSON data: dataclasses become objects, and anything else unknown becomes its string."""
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        return {f.name.rstrip("_"): plain(getattr(value, f.name)) for f in dataclasses.fields(value)}
    if isinstance(value, Mapping):
        return {str(k): plain(v) for k, v in value.items()}
    if isinstance(value, list | tuple | set | frozenset):
        return [plain(v) for v in value]
    if value is None or isinstance(value, bool | int | float | str):
        return value
    return str(value)


def _digest(value: Any) -> str:
    return hashlib.sha256(json.dumps(plain(value), sort_keys=True, separators=(",", ":")).encode()).hexdigest()


@dataclass(frozen=True, slots=True)
class GuardOutcome:
    verdict: Verdict
    reason: str | None = None


@dataclass(slots=True)
class KestEvent:
    """An crewcompose event, as the kest handlers see it in either language."""

    name: str
    data: dict[str, Any]
    session_id: str
    #: The agent's name, or the crew's for crew events.
    agent: str
    #: The fields `match:` narrows on that the event involves: `tool`, `command`, `from`, `to`, ...
    subject: dict[str, str] = field(default_factory=dict)
    #: For hooks: the final verdict of the event's guards.
    verdict: str | None = None

    @property
    def lineage_key(self) -> str:
        """The lineage this event belongs to: a crew/v2 workflow instance, else the session, where a crew
        member's session (`<run>:<member>`) shares its crew run's."""
        if "workflow" in self.subject and isinstance(self.data.get("key"), str):
            return f"{self.subject['workflow']}/{self.data['key']}"
        return self.session_id.split(":", 1)[0]

    @property
    def object(self) -> tuple[str, str]:
        """What the event acts on, as a Kest object: its kind and id."""
        for kind, key in (("tool", "tool"), ("command", "command"), ("gate", "gate"), ("message", "to")):
            if key in self.subject:
                return kind, self.subject[key]
        return "event", self.name

    @classmethod
    def of(cls, event: Any) -> KestEvent:
        """From an crewcompose_adapter `PolicyEvent`."""
        subject = {key: getattr(event, "from_" if key == "from" else key, None) for key in MATCH_KEYS}
        return cls(
            name=event.name,
            data=plain(event.data),
            session_id=event.session.id,
            agent=event.session.agent,
            subject={k: v for k, v in subject.items() if isinstance(v, str)},
            verdict=getattr(event, "verdict", None),
        )

    @classmethod
    def from_json(cls, body: Mapping[str, Any]) -> KestEvent:
        """From the TypeScript adapter's `PolicyEvent`, as the sidecar receives it."""
        session = body.get("session") or {}
        return cls(
            name=str(body["name"]),
            data=dict(body.get("data") or {}),
            session_id=str(session.get("id", "")),
            agent=str(session.get("agent", "")),
            subject={k: body[k] for k in MATCH_KEYS if isinstance(body.get(k), str)},
            verdict=body.get("verdict"),
        )
