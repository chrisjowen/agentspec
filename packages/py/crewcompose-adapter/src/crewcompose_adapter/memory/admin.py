"""The administrative memory API: what an agent's memories hold for a person, and "forget me"."""

from __future__ import annotations

import uuid
from typing import TYPE_CHECKING

from ..bindings import fill_deep
from ..clock import utc_now
from ..handlers import SessionInfo
from ..policy import Policy
from .sources import recallable
from .types import Identity, MemoryItem, MemoryProvider, MemoryRequest, ScopeKey

if TYPE_CHECKING:
    from ..runtime import AgentOptions
    from ..types import ResolvedAgent


class MemoryOwner(Identity, total=False):
    """The identities `memories` and `forget` act on: a user, a tenant, a crew run or one session."""

    session: str


async def list_memories(agent: ResolvedAgent, options: AgentOptions, owner: MemoryOwner) -> dict[str, list[MemoryItem]]:
    """Every item the agent's memories hold for an owner, by memory.

    A recall like any other: only items within the memory's retention (by the agent's clock) are
    shown, `after_recall` runs per memory, and a denied memory's items are withheld.
    """
    out: dict[str, list[MemoryItem]] = {}
    policy = _admin_policy(agent, options)
    for name, provider_name, provider, request in _owned(agent, options, owner):
        now = options.now() if options.now is not None else utc_now()
        items = recallable(name, provider_name, request, await provider.list(request), now)
        decision = await policy.evaluate(
            "after_recall", {"items": [item.text for item in items], "scope": request.scope.scope}, memory=name
        )
        out[name] = items if decision.verdict == "allow" else []
    return out


async def forget_memories(
    agent: ResolvedAgent, options: AgentOptions, owner: MemoryOwner, memory: str | None = None
) -> dict[str, int]:
    """Delete everything the agent's memories hold for an owner ("forget me"), or one memory's. Returns the count deleted, by memory.

    A deletion the person asked for, not a recall or a write: `on_memory_forget` runs hooks
    only, so nothing here can be blocked or altered.
    """
    out: dict[str, int] = {}
    policy = _admin_policy(agent, options)
    for name, _provider_name, provider, request in _owned(agent, options, owner):
        if memory is not None and memory != name:
            continue
        count = await provider.forget(request)
        out[name] = count
        await policy.evaluate(
            "on_memory_forget", {"scope": request.scope.scope, "ids": "all", "count": count}, memory=name
        )
    return out


def _admin_policy(agent: ResolvedAgent, options: AgentOptions) -> Policy:
    """A policy for the administrative memory API, which runs outside any one session."""
    return Policy(
        agent, SessionInfo(str(uuid.uuid4()), agent.name, {}), options.handlers, options.approve, options.on_hook_error
    )


def _owned(
    agent: ResolvedAgent, options: AgentOptions, owner: MemoryOwner
) -> list[tuple[str, str, MemoryProvider, MemoryRequest]]:
    """The memories whose scope the owner names (user, tenant, crew or session), with their provider (name and instance) and the request that reaches them."""
    out: list[tuple[str, str, MemoryProvider, MemoryRequest]] = []
    for memory in agent.memory:
        id = None if memory.scope == "agent" else owner.get(memory.scope)
        if id is None or id == "":
            continue
        config = fill_deep(
            memory.with_, options.secrets, f'memory "{memory.name}"', options.environment, agent.environment
        )
        request = MemoryRequest(memory.name, agent.name, ScopeKey(memory.scope, id), config, memory.retention_ms)
        provider = options.handlers.get_memory(memory.provider)
        assert provider is not None  # checked when the agent was bound
        out.append((memory.name, memory.provider, provider, request))
    return out
