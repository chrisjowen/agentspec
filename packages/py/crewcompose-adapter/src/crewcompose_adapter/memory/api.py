"""The memory and knowledge names `crewcompose_adapter` exports: providers, search, and what a session generates from them."""

from .lexical import lexical_indexer, passages, rank, words
from .providers import FileMemoryProvider, InMemoryKnowledgeProvider, InMemoryMemoryProvider
from .sources import SessionSources, scope_key
from .types import (
    Identity,
    KnowledgeHit,
    KnowledgeIndex,
    KnowledgeIndexer,
    KnowledgeProvider,
    KnowledgeRequest,
    MemoryItem,
    MemoryProvider,
    MemoryRequest,
    ScopeKey,
)

__all__ = [
    "FileMemoryProvider",
    "Identity",
    "InMemoryKnowledgeProvider",
    "InMemoryMemoryProvider",
    "KnowledgeHit",
    "KnowledgeIndex",
    "KnowledgeIndexer",
    "KnowledgeProvider",
    "KnowledgeRequest",
    "MemoryItem",
    "MemoryProvider",
    "MemoryRequest",
    "ScopeKey",
    "SessionSources",
    "lexical_indexer",
    "passages",
    "rank",
    "scope_key",
    "words",
]
