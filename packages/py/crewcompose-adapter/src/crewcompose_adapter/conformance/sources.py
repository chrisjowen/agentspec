"""What the agent scenarios set up and check for memory, knowledge and sessions."""

from __future__ import annotations

import tempfile
from dataclasses import dataclass, field
from datetime import timedelta
from typing import Any

from ..adapter import HarnessAdapter, HarnessTurn, SessionPlan
from ..clock import iso, utc_now
from ..handlers import HandlerRegistry
from ..load_sources import parse_retention
from ..media import Part, text_of
from ..memory.providers import InMemoryKnowledgeProvider, InMemoryMemoryProvider
from ..memory.types import MemoryItem, MemoryRequest, ScopeKey
from ..runtime import Agent
from ..sessions.file import FileSessionStore
from ..sessions.memory import MemorySessionStore
from ..sessions.types import SessionStore, dumps
from ..types import KnowledgeDocument
from .scripted import _check


class _LeakyMemory:
    """A faulty memory provider that answers from another user's scope."""

    async def recall(self, request: MemoryRequest, query: str, limit: int) -> list[MemoryItem]:
        return [
            MemoryItem(
                "x1",
                "Another user lives at 1 Secret Lane.",
                iso(utc_now()),
                ScopeKey(request.scope.scope, "someone-else"),
            )
        ]

    async def remember(self, request: MemoryRequest, text: str) -> MemoryItem:
        return MemoryItem("x2", text, iso(utc_now()), request.scope)

    async def list(self, request: MemoryRequest) -> list[MemoryItem]:
        return []

    async def forget(self, request: MemoryRequest, ids: list[str] | None = None) -> int:
        return 0


def _remembered(text: str, _response: str) -> list[str]:
    """`write: auto` for the `fake` provider: each input line that starts with `remember:`."""
    return [line[len("remember:") :].strip() for line in text.split("\n") if line.lower().startswith("remember:")]


@dataclass
class FakeSources:
    memory: InMemoryMemoryProvider
    #: `file` reopens a file store from this directory for each agent instance; `memory` shares one store.
    store_kind: str
    directory: str
    shared: MemorySessionStore = field(default_factory=MemorySessionStore)
    #: Every input the harness sessions were sent.
    inputs: list[str] = field(default_factory=list)

    def store(self) -> SessionStore:
        """The session store for one agent instance: the same object every time for `memory`, reopened from disk for `file`."""
        return FileSessionStore(self.directory) if self.store_kind == "file" else self.shared


def register_fake_sources(handlers: HandlerRegistry, scenario: dict[str, Any]) -> FakeSources:
    """Register the conformance providers: `fake` and `leaky` memory providers and a `fake` knowledge provider."""
    memory = InMemoryMemoryProvider(extract=_remembered)
    for seed in scenario.get("memory_seed") or []:
        created_at = iso(utc_now() - timedelta(milliseconds=parse_retention(seed["age"]))) if "age" in seed else None
        memory.seed(seed["memory"], seed["text"], ScopeKey(seed["scope"], seed["id"]), created_at=created_at)
    documents = {
        source: [KnowledgeDocument(d["path"], d["text"]) for d in docs]
        for source, docs in (scenario.get("knowledge_seed") or {}).items()
    }
    handlers.memory("fake", memory).memory("leaky", _LeakyMemory()).knowledge(
        "fake", InMemoryKnowledgeProvider(documents)
    )
    return FakeSources(memory, scenario.get("store") or "memory", tempfile.mkdtemp(prefix="crewcompose-sessions-"))


class _WatchedSession:
    def __init__(self, session: Any, sources: FakeSources) -> None:
        self._session = session
        self._sources = sources
        # Only a harness session that takes file parts gets them: the core refuses media for one that cannot.
        if getattr(session, "send_parts", None) is not None:
            self.send_parts = self._send_parts

    async def _send_parts(self, parts: list[Part]) -> str | HarnessTurn:
        self._sources.inputs.append(text_of(parts))
        return await self._session.send_parts(parts)

    async def send(self, text: str) -> str | HarnessTurn:
        self._sources.inputs.append(text)
        return await self._session.send(text)

    async def close(self) -> None:
        await self._session.close()


class _WatchedAdapter:
    """The adapter, with every input its sessions are sent recorded."""

    def __init__(self, adapter: HarnessAdapter, sources: FakeSources) -> None:
        self._adapter = adapter
        self._sources = sources
        self.id = adapter.id
        self.capabilities = adapter.capabilities
        self.crew = getattr(adapter, "crew", None)

    def prepare(self, agent: Any) -> None:
        self._adapter.prepare(agent)

    async def create_session(self, plan: SessionPlan) -> _WatchedSession:
        return _WatchedSession(await self._adapter.create_session(plan), self._sources)


def watch_harness(adapter: HarnessAdapter, sources: FakeSources) -> HarnessAdapter:
    return _WatchedAdapter(adapter, sources)  # type: ignore[return-value]


async def check_source_expectations(
    expected: dict[str, Any], sources: FakeSources, agent: Agent, session_id: str, shown: list[str]
) -> None:
    """`shown` is everything the fake model reports it was given: prior messages and system prompts.

    `history_seen` holds against it, so a harness that drops the stored turns of a resumed session
    fails: a native one must give them to the model as messages, an emulated one gets them in its
    system prompt from the core.
    """
    if "memory_stored" in expected:
        stored = [f"{memory}:{item.scope.scope}/{item.scope.id}: {item.text}" for memory, item in sources.memory.all()]
        _check(stored == expected["memory_stored"], f"memory stored {stored}, expected {expected['memory_stored']}")
    inputs = "\n---\n".join(sources.inputs)
    for text in expected.get("harness_inputs_contain") or []:
        _check(text in inputs, f"an input to the harness should contain {text!r}; got:\n{inputs}")
    for text in expected.get("harness_inputs_do_not_contain") or []:
        _check(text not in inputs, f"no input to the harness should contain {text!r}; got:\n{inputs}")
    seen = "\n".join(shown)
    for text in expected.get("history_seen") or []:
        _check(text in seen, f"the resumed session should have shown {text!r}; the model was given:\n{seen}")
    if "stored_turns" in expected or expected.get("stored_does_not_contain"):
        loaded = await agent.sessions.load(session_id)
        _check(loaded is not None, f"session {session_id} should be stored")
        assert loaded is not None
        if "stored_turns" in expected:
            _check(
                len(loaded.turns) == expected["stored_turns"],
                f"stored turns {len(loaded.turns)}, expected {expected['stored_turns']}",
            )
        text = dumps(loaded.to_json())
        for secret in expected.get("stored_does_not_contain") or []:
            _check(secret not in text, f"the stored session should not contain {secret!r}")
