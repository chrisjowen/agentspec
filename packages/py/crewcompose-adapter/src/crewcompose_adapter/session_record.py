"""What a stored session records of its agent, and when it may be resumed."""

from __future__ import annotations

import hashlib
from typing import Any

from crewcompose import Lock, serialize_lock

from .errors import SessionResumeError
from .memory.types import Identity
from .sessions.types import NewSession, SessionRecord
from .types import ResolvedAgent


def lock_hash(lock: Lock) -> str:
    """The hash a session records of the lock its agent was held to."""
    return f"sha256-{hashlib.sha256(serialize_lock(lock).encode('utf-8')).hexdigest()}"


def new_session_record(
    agent: ResolvedAgent,
    session_id: str,
    params: dict[str, Any],
    identity: Identity | None,
    fallback_retention: str | None,
) -> NewSession:
    """The record a new session of `agent` is stored with.

    Its retention is the agent file's own `session.retention`, else `fallback_retention` (a crew's
    `session.retention`, for its members).
    """
    record: NewSession = {"id": session_id, "agent": agent.name, "params": params}
    if agent.hash is not None:
        record["agentHash"] = agent.hash
    if agent.lock is not None:
        record["lockHash"] = lock_hash(agent.lock)
    if identity is not None:
        record["identity"] = identity
    retention = (
        agent.session.retention
        if agent.session is not None and agent.session.retention is not None
        else fallback_retention
    )
    if retention is not None:
        record["retention"] = retention
    return record


def _identity(identity: Identity | None) -> dict[str, str]:
    return {k: v for k, v in sorted((identity or {}).items()) if v is not None}


def check_resumable(
    session: SessionRecord, agent: ResolvedAgent, *, identity: Identity | None, allow_changed: bool
) -> None:
    """Refuse to resume a stored session that ended, belongs to another agent, was started for another
    identity (when one is given), or whose agent file or lock changed since it started (unless `allow_changed`)."""
    session_id = session["id"]
    if session["agent"] != agent.name:
        raise SessionResumeError(session_id, f'it belongs to agent "{session["agent"]}"')
    if session["status"] == "ended":
        raise SessionResumeError(session_id, "it has ended (an after_turn guard denied, or a limit ended it)")
    if not allow_changed:
        if session.get("agentHash") != agent.hash:
            raise SessionResumeError(
                session_id, "the agent file changed since it started; pass allow_changed to resume it anyway"
            )
        lock = lock_hash(agent.lock) if agent.lock is not None else None
        if session.get("lockHash") != lock:
            raise SessionResumeError(
                session_id, "the lock changed since it started; pass allow_changed to resume it anyway"
            )
    if identity is not None and _identity(identity) != _identity(session.get("identity")):
        raise SessionResumeError(session_id, "the identity differs from the one it started with")
