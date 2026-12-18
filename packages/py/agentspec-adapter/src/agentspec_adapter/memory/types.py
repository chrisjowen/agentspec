"""What memory and knowledge providers are given and return."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Protocol, TypeAlias, TypedDict

from ..types import KnowledgePartSpec, MemoryScope


class Identity(TypedDict, total=False):
    """Who a session runs for. The runtime binds `user`, `tenant` and `crew` memories to these ids; agent files never carry them."""

    user: str
    tenant: str
    #: The crew run (crew/v1) a member's session belongs to. The crew runtime sets it.
    crew: str


@dataclass(frozen=True, slots=True)
class ScopeKey:
    """The identity one memory is bound to in one session: its scope and the id that scope resolves to."""

    scope: MemoryScope
    id: str


@dataclass(slots=True)
class MemoryItem:
    """One remembered fact."""

    id: str
    text: str
    #: ISO 8601 time it was stored; retention is counted from it.
    created_at: str
    #: The scope it was stored under. A provider must only return items of the scope it was asked for.
    scope: ScopeKey
    #: Relevance to the query, higher is better, when the provider ranks.
    score: float | None = None


@dataclass(frozen=True, slots=True)
class MemoryRequest:
    """What every memory provider call names: which memory, whose, and the memory's settings."""

    #: The memory's name in the agent file. Providers keep each memory (and each scope id) apart.
    memory: str
    agent: str
    scope: ScopeKey
    #: The memory's `with:`, secrets filled.
    config: dict[str, Any] = field(default_factory=dict)
    #: The memory's `retention`, in milliseconds. A provider SHOULD delete items older than this.
    retention_ms: int | None = None


class MemoryProvider(Protocol):
    """A memory provider: a host binding, registered by name, like a handler (mem0, Docket, a database, a file).

    The runtime applies scope, retention and guards around every call. For `write: auto`, a
    provider also has `extract(request, input, response) -> list[str]`: the facts worth keeping
    from a finished turn, each of which still passes `before_memory_write`. A provider without
    it cannot back `write: auto`.
    """

    async def recall(self, request: MemoryRequest, query: str, limit: int) -> list[MemoryItem]:
        """The items most relevant to `query`, at most `limit`, from `request.scope` only."""
        ...

    async def remember(self, request: MemoryRequest, text: str) -> MemoryItem:
        """Store one fact and return it as stored."""
        ...

    async def list(self, request: MemoryRequest) -> list[MemoryItem]:
        """Every item of `request.scope`, oldest first: how a user inspects what an agent remembers about them."""
        ...

    async def forget(self, request: MemoryRequest, ids: list[str] | None = None) -> int:
        """Delete the given items, or every item of `request.scope` ("forget me"). Returns how many were deleted."""
        ...


#: A provider's `write: auto` extractor: (request, input, response) → the facts worth keeping.
Extractor: TypeAlias = Callable[[MemoryRequest, str, str], Awaitable[list[str]]]


@dataclass(slots=True)
class KnowledgeHit:
    """One search result from a knowledge source."""

    #: Stable within the source, e.g. `policies/refunds.md#2`.
    id: str
    text: str
    #: Where it came from: a document path for a part, whatever the provider reports for a live store.
    source: str
    score: float | None = None


@dataclass(frozen=True, slots=True)
class KnowledgeRequest:
    """One search of a live knowledge store."""

    #: The knowledge source's name in the agent file.
    source: str
    agent: str
    query: str
    limit: int
    #: The source's `with:`, secrets filled.
    config: dict[str, Any] = field(default_factory=dict)


class KnowledgeProvider(Protocol):
    """A live knowledge store, registered by name like a handler."""

    async def search(self, request: KnowledgeRequest) -> list[KnowledgeHit]: ...


class KnowledgeIndex(Protocol):
    """A searchable index over one knowledge part's documents. `search` may be a coroutine."""

    def search(self, query: str, limit: int) -> list[KnowledgeHit] | Awaitable[list[KnowledgeHit]]: ...


#: Builds the index for a knowledge part. The same part hash gives the same documents, so an
#: indexer may cache by `integrity`. The default (`lexical_indexer`) ranks paragraphs by the
#: query words they contain; a host can plug in embeddings instead.
KnowledgeIndexer: TypeAlias = Callable[[KnowledgePartSpec], KnowledgeIndex]
