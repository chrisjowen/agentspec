"""One session's memories and knowledge sources: the tools they generate, recall into a turn, and writes."""

from __future__ import annotations

import inspect
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Generic, TypeVar

from ..adapter import BoundTool
from ..bindings import SecretResolver, fill_deep
from ..clock import epoch_ms, utc_now
from ..errors import BindingError, MemoryScopeError
from ..handlers import HandlerRegistry
from ..policy import Policy
from ..preflight import EnvironmentResolver
from ..types import KnowledgeSpec, MemorySpec, ResolvedAgent
from .lexical import lexical_indexer
from .types import (
    Identity,
    KnowledgeHit,
    KnowledgeIndex,
    KnowledgeIndexer,
    KnowledgeRequest,
    MemoryItem,
    MemoryProvider,
    MemoryRequest,
    ScopeKey,
)

T = TypeVar("T")


def check_providers(agent: ResolvedAgent, handlers: HandlerRegistry) -> None:
    """Check every memory and knowledge provider the agent names is registered and can do what the agent asks of it."""
    for memory in agent.memory:
        provider = handlers.get_memory(memory.provider)
        if provider is None:
            raise BindingError(f'no memory provider "{memory.provider}" is registered (memory "{memory.name}")')
        if memory.write == "auto" and getattr(provider, "extract", None) is None:
            raise BindingError(
                f'memory "{memory.name}" has write: auto, but provider "{memory.provider}" cannot extract facts from a turn'
            )
    for source in agent.knowledge:
        if source.kind == "live" and handlers.get_knowledge(source.provider) is None:
            raise BindingError(f'no knowledge provider "{source.provider}" is registered (knowledge "{source.name}")')


def index_knowledge(agent: ResolvedAgent, indexer: KnowledgeIndexer | None = None) -> dict[str, KnowledgeIndex]:
    """Index every knowledge part of the agent once, by source name."""
    build = indexer or lexical_indexer
    return {source.name: build(source) for source in agent.knowledge if source.kind == "part"}


def scope_key(memory: MemorySpec, identity: Identity, agent: str, session_id: str) -> ScopeKey:
    """The identity a memory's scope binds to in a session. A scope whose identity the runtime was not given is refused."""
    ids: dict[str, str | None] = {
        "user": identity.get("user"),
        "tenant": identity.get("tenant"),
        "crew": identity.get("crew"),
        "agent": agent,
        "session": session_id,
    }
    value = ids[memory.scope]
    if value is None or value == "":
        raise MemoryScopeError(
            memory.name, f'scope "{memory.scope}" needs the session\'s {memory.scope} identity, and none was given'
        )
    return ScopeKey(memory.scope, value)


def check_memory_scope(memory_name: str, provider_name: str, scope: ScopeKey, items: list[MemoryItem]) -> None:
    """Check every item a provider returned truly belongs to the scope it was asked for; a provider bug must not leak another scope's items."""
    for item in items:
        if getattr(item, "scope", None) != scope:
            raise MemoryScopeError(
                memory_name,
                f'provider "{provider_name}" returned an item from outside the requested {scope.scope} scope',
            )


def recallable(
    memory_name: str, provider_name: str, request: MemoryRequest, items: list[MemoryItem], now: datetime
) -> list[MemoryItem]:
    """What a recall may deliver of the items a provider returned for `request`.

    Each is checked to belong to the requested scope (`check_memory_scope`), and none older than
    the memory's retention by `now` is kept. Session recall and the administrative `list_memories`
    both use it, so an expired item is never shown either way.
    """
    check_memory_scope(memory_name, provider_name, request.scope, items)
    at = now.timestamp() * 1000
    return [
        item for item in items if request.retention_ms is None or at - epoch_ms(item.created_at) <= request.retention_ms
    ]


@dataclass(frozen=True, slots=True)
class Outcome(Generic[T]):
    """What a recall, write or search came to: the value, or why a guard refused it."""

    ok: bool
    value: T | None = None
    reason: str | None = None


def _limit_of(value: Any, top_k: int) -> int:
    if isinstance(value, (int, float)) and not isinstance(value, bool) and float(value).is_integer() and value >= 1:
        return min(int(value), top_k)
    return top_k


def _listing(lines: list[str], empty: str) -> str:
    return empty if not lines else "\n".join(f"- {line}" for line in lines)


def _hit_line(hit: KnowledgeHit) -> str:
    return f"[{hit.source}] {hit.text}"


def _section(source: str, lines: list[str]) -> str:
    body = "\n".join(lines)
    return f'<recalled source="{source}">\n{body}\n</recalled>'


def _query(what: str, top_k: int) -> dict[str, Any]:
    return {
        "type": "object",
        "properties": {
            "query": {"type": "string", "description": f"What to look for in {what}."},
            "limit": {"type": "integer", "minimum": 1, "maximum": top_k},
        },
        "required": ["query"],
    }


class SessionSources:
    """One session's memories and knowledge sources.

    Every write passes `before_memory_write` and every recall `after_recall`; items are only ever
    read from the session's own scope, and never past their retention.
    """

    def __init__(
        self,
        agent: ResolvedAgent,
        handlers: HandlerRegistry,
        indexes: dict[str, KnowledgeIndex],
        identity: Identity,
        session_id: str,
        policy: Policy,
        secrets: SecretResolver,
        now: Callable[[], datetime] | None = None,
        environment: EnvironmentResolver | None = None,
    ) -> None:
        self._agent = agent
        self._handlers = handlers
        self._indexes = indexes
        self._policy = policy
        self._secrets = secrets
        self._environment = environment
        self._now = now or utc_now
        self._scopes = {memory.name: scope_key(memory, identity, agent.name, session_id) for memory in agent.memory}
        #: Ids of memories written since the last drain_writes.
        self._written: list[str] = []
        #: `write: auto` facts a guard refused, by memory, as notice lines for the next turn's input.
        self._refused: dict[str, list[str]] = {}

    def tools(self) -> list[BoundTool]:
        """`recall_<name>`, `remember_<name>` and `search_<name>`, as the agent's blocks ask for them."""
        tools: list[BoundTool] = []
        for memory in self._agent.memory:
            about = memory.description or f'the "{memory.name}" memory'
            if memory.read == "tool":

                async def recall(args: dict[str, Any], memory: MemorySpec = memory) -> str:
                    result = await self.recall(
                        memory, str(args.get("query", "")), _limit_of(args.get("limit"), memory.top_k)
                    )
                    if not result.ok:
                        return f"Recall withheld: {result.reason}"
                    return _listing([item.text for item in result.value or []], "Nothing recalled.")

                tools.append(
                    BoundTool(
                        f"recall_{memory.name}",
                        f"Recall facts remembered in {about}.",
                        _query(about, memory.top_k),
                        "function",
                        recall,
                    )
                )
            if memory.write == "tool":

                async def remember(args: dict[str, Any], memory: MemorySpec = memory) -> str:
                    result = await self.remember(memory, str(args.get("text", "")))
                    return "Remembered." if result.ok else f"Memory write denied: {result.reason}"

                parameters = {
                    "type": "object",
                    "properties": {"text": {"type": "string", "description": "The fact, in one sentence."}},
                    "required": ["text"],
                }
                tools.append(
                    BoundTool(
                        f"remember_{memory.name}",
                        f"Remember one fact in {about} for later sessions.",
                        parameters,
                        "function",
                        remember,
                    )
                )
        for source in self._agent.knowledge:
            if source.search != "tool":
                continue
            about = source.description or f'the "{source.name}" knowledge source'

            async def search(args: dict[str, Any], source: KnowledgeSpec = source) -> str:
                result = await self.search(
                    source, str(args.get("query", "")), _limit_of(args.get("limit"), source.top_k)
                )
                if not result.ok:
                    return f"Search results withheld: {result.reason}"
                return _listing([_hit_line(hit) for hit in result.value or []], "Nothing found.")

            tools.append(
                BoundTool(f"search_{source.name}", f"Search {about}.", _query(about, source.top_k), "function", search)
            )
        return tools

    @property
    def recalls_automatically(self) -> bool:
        """Whether any memory or knowledge source recalls into turns (`read: auto`, `search: auto`)."""
        return any(m.read == "auto" for m in self._agent.memory) or any(
            k.search == "auto" for k in self._agent.knowledge
        )

    async def augment(self, text: str) -> str:
        """The turn's input with what `read: auto` memories and `search: auto` sources recall for it.

        Memories then knowledge in written order, each in a section naming its source, ahead of
        the input. Recalled text never joins the system prompt. Ahead of those, once, a
        `<memory-write-denied>` section per memory for each `write: auto` fact a guard refused
        since the last turn, so the model is told it was not stored.
        """
        sections = [
            f'<memory-write-denied source="memory:{name}">\n' + "\n".join(lines) + "\n</memory-write-denied>"
            for name, lines in self._refused.items()
        ]
        self._refused = {}
        for memory in self._agent.memory:
            if memory.read != "auto":
                continue
            recalled = await self.recall(memory, text, memory.top_k)
            if recalled.ok and recalled.value:
                sections.append(_section(f"memory:{memory.name}", [f"- {item.text}" for item in recalled.value]))
        for source in self._agent.knowledge:
            if source.search != "auto":
                continue
            found = await self.search(source, text, source.top_k)
            if found.ok and found.value:
                sections.append(_section(f"knowledge:{source.name}", [f"- {_hit_line(hit)}" for hit in found.value]))
        return text if not sections else "\n".join(sections) + "\n\n" + text

    async def extract(self, text: str, response: str) -> None:
        """`write: auto`: ask each such memory's provider for the facts worth keeping, and write each one through the guards.

        A refused fact is not stored; the model is told with the next turn's input.
        """
        for memory in self._agent.memory:
            if memory.write != "auto":
                continue
            extract = self._provider(memory).extract  # type: ignore[attr-defined]  # checked by check_providers
            for fact in await extract(self._request(memory), text, response):
                result = await self.remember(memory, fact)
                if not result.ok:
                    self._refused.setdefault(memory.name, []).append(f"- {fact}: {result.reason}")

    async def recall(self, memory: MemorySpec, query: str, limit: int) -> Outcome[list[MemoryItem]]:
        """Recall from one memory: its own scope only, within its retention, through `after_recall`."""
        request = self._request(memory)
        limit = max(0, limit)
        items = await self._provider(memory).recall(request, query, limit)
        kept = recallable(memory.name, memory.provider, request, items, self._now())[:limit]
        decision = await self._policy.evaluate(
            "after_recall",
            {"query": query, "items": [item.text for item in kept], "scope": request.scope.scope},
            memory=memory.name,
        )
        return (
            Outcome(True, kept) if decision.verdict == "allow" else Outcome(False, reason=decision.reason or "denied")
        )

    async def remember(self, memory: MemorySpec, text: str) -> Outcome[MemoryItem]:
        """Write one fact through `before_memory_write`; a denied fact is not stored."""
        request = self._request(memory)
        decision = await self._policy.evaluate(
            "before_memory_write", {"text": text, "scope": request.scope.scope}, memory=memory.name
        )
        if decision.verdict == "deny":
            return Outcome(False, reason=decision.reason or "denied")
        item = await self._provider(memory).remember(request, text)
        self._written.append(item.id)
        return Outcome(True, item)

    async def search(self, source: KnowledgeSpec, query: str, limit: int) -> Outcome[list[KnowledgeHit]]:
        """Search one knowledge source through `after_recall`."""
        limit = max(0, limit)
        if source.kind == "part":
            found = self._indexes[source.name].search(query, limit)
            hits = await found if inspect.isawaitable(found) else found
        else:
            provider = self._handlers.get_knowledge(source.provider)
            assert provider is not None  # checked by check_providers
            config = fill_deep(
                source.with_, self._secrets, f'knowledge "{source.name}"', self._environment, self._agent.environment
            )
            hits = await provider.search(KnowledgeRequest(source.name, self._agent.name, query, limit, config))
        kept = list(hits)[:limit]
        decision = await self._policy.evaluate(
            "after_recall",
            {"query": query, "items": [hit.text for hit in kept], "live": source.kind == "live"},
            knowledge=source.name,
        )
        return (
            Outcome(True, kept) if decision.verdict == "allow" else Outcome(False, reason=decision.reason or "denied")
        )

    def drain_writes(self) -> list[str]:
        """The memory ids written since the last call."""
        written, self._written = self._written, []
        return written

    def _provider(self, memory: MemorySpec) -> MemoryProvider:
        provider = self._handlers.get_memory(memory.provider)
        assert provider is not None  # checked by check_providers
        return provider

    def _request(self, memory: MemorySpec) -> MemoryRequest:
        config = fill_deep(
            memory.with_, self._secrets, f'memory "{memory.name}"', self._environment, self._agent.environment
        )
        return MemoryRequest(memory.name, self._agent.name, self._scopes[memory.name], config, memory.retention_ms)
