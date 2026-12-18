"""Port of test/memory.test.ts."""

from __future__ import annotations

import asyncio
import json
import threading
from collections.abc import Callable
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

from crewcompose_adapter import (
    AgentLoadError,
    BindingError,
    FileMemoryProvider,
    HandlerRegistry,
    InMemoryMemoryProvider,
    KnowledgeDocument,
    KnowledgeLiveSpec,
    KnowledgePartSpec,
    MemoryItem,
    MemoryRequest,
    MemoryScopeError,
    MemorySpec,
    Policy,
    ResolvedAgent,
    ScopeKey,
    SessionInfo,
    SessionSources,
    create_agent,
    document_glob,
    lexical_indexer,
    passages,
    rank,
    words,
)
from crewcompose_adapter.conformance import ScriptedModel
from crewcompose_adapter.memory.providers import file_name
from crewcompose_adapter.memory.types import KnowledgeHit, KnowledgeRequest
from reference_adapter import ReferenceAdapter


def request(id: str = "u1", retention_ms: int | None = None) -> MemoryRequest:
    return MemoryRequest("customer", "desk", ScopeKey("user", id), {}, retention_ms)


def test_matches_lower_cased_ascii_words_and_ranks_by_shared_words_ties_in_order() -> None:
    assert words("Refunds take 5 DAYS, maybe.") == ["refunds", "take", "5", "days", "maybe"]
    ranked = rank("refunds days", ["refunds", "days and refunds", "nothing", "refunds again"], lambda t: t, 5)
    assert [r.item for r in ranked] == ["days and refunds", "refunds", "refunds again"]
    assert [r.item for r in rank("", ["a", "b"], lambda t: t, 1)] == ["a"]


async def test_splits_documents_into_paragraph_passages() -> None:
    doc = KnowledgeDocument("a.md", "# Title\n\nFirst para\nstill first.\n\n  \nSecond.")
    assert [p.id for p in passages(doc)] == ["a.md#1", "a.md#2", "a.md#3"]
    index = lexical_indexer(
        KnowledgePartSpec("kb", "file:./kb", "sha256-x", [KnowledgeDocument("a.md", "Cats purr.\n\nDogs bark.")])
    )
    assert [h.text for h in index.search("do dogs bark", 5)] == ["Dogs bark."]


def test_reads_documents_globs_double_star_spans_directories_single_star_does_not() -> None:
    assert document_glob("policies/**/*.md").search("policies/a.md")
    assert document_glob("policies/**/*.md").search("policies/x/y/a.md")
    assert not document_glob("*.md").search("x/a.md")
    assert document_glob("doc?.txt").search("doc1.txt")


PROVIDERS: dict[str, Callable[[Path], InMemoryMemoryProvider | FileMemoryProvider]] = {
    "InMemoryMemoryProvider": lambda _dir: InMemoryMemoryProvider(),
    "FileMemoryProvider": lambda dir: FileMemoryProvider(dir),
}


@pytest.mark.parametrize("name", PROVIDERS)
async def test_remembers_recalls_lists_and_forgets_within_one_scope(name: str, tmp_path: Path) -> None:
    provider = PROVIDERS[name](tmp_path)
    await provider.remember(request(), "Prefers metric units.")
    await provider.remember(request(), "Lives in Perth.")
    await provider.remember(request("u2"), "Prefers imperial units.")
    assert [i.text for i in await provider.recall(request(), "which units", 5)] == ["Prefers metric units."]
    assert [i.text for i in await provider.list(request())] == ["Prefers metric units.", "Lives in Perth."]
    first = (await provider.list(request()))[0]
    assert await provider.forget(request(), [first.id]) == 1
    assert [i.text for i in await provider.list(request())] == ["Lives in Perth."]
    assert await provider.forget(request()) == 1
    assert await provider.list(request()) == []
    assert len(await provider.list(request("u2"))) == 1


@pytest.mark.parametrize("name", PROVIDERS)
async def test_does_not_recall_items_past_the_retention(name: str, tmp_path: Path) -> None:
    provider = PROVIDERS[name](tmp_path)
    await provider.remember(request(), "Plan is Basic.")
    assert await provider.recall(request(retention_ms=-1), "plan", 5) == []


async def test_checks_a_memorys_retention_against_the_injected_clock_not_the_wall_clock(tmp_path: Path) -> None:
    def fake_now() -> datetime:
        return datetime(2020, 6, 1, tzinfo=UTC)

    (tmp_path / "config.yaml").write_text(
        "\n".join(
            [
                "spec: agent/v1",
                "name: desk",
                "prompt: Help.",
                "memory:",
                "  customer: { provider: mem, scope: user, retention: 180d }",
            ]
        ),
        encoding="utf-8",
    )
    memory = InMemoryMemoryProvider(now=fake_now)
    memory.seed("customer", "Prefers metric units.", ScopeKey("user", "u1"))
    model = ScriptedModel()
    model.push([{"tool_calls": [{"name": "recall_customer", "args": {"query": "units"}}]}, {"text": "done"}])
    agent = await create_agent(
        tmp_path / "config.yaml",
        ReferenceAdapter(model),
        handlers=HandlerRegistry().memory("mem", memory),
        now=fake_now,
    )
    session = await agent.start_session(identity={"user": "u1"})
    await session.turn("Which units?")
    assert any("Prefers metric units." in s for s in model.seen), (
        f"expected the recalled fact in what the model saw:\n{chr(10).join(model.seen)}"
    )


class _NaiveMemoryProvider:
    """A provider that ignores `limit` itself (unlike the reference providers' own ranking),
    so only SessionSources' own clamp decides what a negative limit returns."""

    def __init__(self, items: list[MemoryItem]) -> None:
        self._items = items

    async def recall(self, request: MemoryRequest, query: str, limit: int) -> list[MemoryItem]:
        return self._items

    async def remember(self, request: MemoryRequest, text: str) -> MemoryItem:
        return MemoryItem("x", text, datetime.now(UTC).isoformat(), request.scope)

    async def list(self, request: MemoryRequest) -> list[MemoryItem]:
        return self._items

    async def forget(self, request: MemoryRequest, ids: list[str] | None = None) -> int:
        return 0


async def test_clamps_a_negative_limit_to_zero_rather_than_slicing_from_the_end() -> None:
    items = [
        MemoryItem(f"m{i}", text, datetime.now(UTC).isoformat(), ScopeKey("user", "u1"))
        for i, text in enumerate(["a", "b", "c"])
    ]
    handlers = HandlerRegistry().memory("mem", _NaiveMemoryProvider(items))
    memory_spec = MemorySpec(name="customer", provider="mem", scope="user", read="tool", write="none", top_k=5)
    agent_def = ResolvedAgent(
        name="desk",
        prompt="Help.",
        params={},
        tools=[],
        mcp=[],
        skills=[],
        hooks={},
        guards={},
        extensions=[],
        events=[],
        memory=[memory_spec],
    )
    policy = Policy(agent_def, SessionInfo("s1", "desk", {}), handlers)
    sources = SessionSources(agent_def, handlers, {}, {"user": "u1"}, "s1", policy, lambda _name: None)
    result = await sources.recall(memory_spec, "units", -1)
    assert result.ok is True
    assert result.value == []


async def test_fills_env_name_in_a_memory_and_knowledge_sources_with_the_same_as_secret_name() -> None:
    seen: dict[str, dict[str, Any]] = {}

    class _Memory:
        async def recall(self, request: MemoryRequest, query: str, limit: int) -> list[MemoryItem]:
            seen["memory"] = request.config
            return []

        async def remember(self, request: MemoryRequest, text: str) -> MemoryItem:
            return MemoryItem("x", text, datetime.now(UTC).isoformat(), request.scope)

        async def list(self, request: MemoryRequest) -> list[MemoryItem]:
            return []

        async def forget(self, request: MemoryRequest, ids: list[str] | None = None) -> int:
            return 0

    class _Knowledge:
        async def search(self, request: KnowledgeRequest) -> list[KnowledgeHit]:
            seen["knowledge"] = request.config
            return []

    handlers = HandlerRegistry().memory("mem", _Memory()).knowledge("kb", _Knowledge())
    memory_spec = MemorySpec(
        name="customer",
        provider="mem",
        scope="user",
        read="tool",
        write="none",
        top_k=5,
        with_={"space": "${env:MEM_SPACE}"},
    )
    knowledge_spec = KnowledgeLiveSpec(
        name="kb", provider="kb", search="tool", top_k=5, with_={"space": "${env:KB_SPACE}"}
    )
    agent_def = ResolvedAgent(
        name="desk",
        prompt="Help.",
        params={},
        tools=[],
        mcp=[],
        skills=[],
        hooks={},
        guards={},
        extensions=[],
        events=[],
        memory=[memory_spec],
        knowledge=[knowledge_spec],
    )
    policy = Policy(agent_def, SessionInfo("s1", "desk", {}), handlers)
    environment = {"MEM_SPACE": "prod-mem", "KB_SPACE": "prod-kb"}.get
    sources = SessionSources(
        agent_def, handlers, {}, {"user": "u1"}, "s1", policy, lambda _name: None, environment=environment
    )
    await sources.recall(memory_spec, "units", 5)
    await sources.search(knowledge_spec, "units", 5)
    assert seen["memory"] == {"space": "prod-mem"}
    assert seen["knowledge"] == {"space": "prod-kb"}


async def test_shows_a_user_what_the_agent_remembers_about_them_and_forgets_it_on_request(tmp_path: Path) -> None:
    (tmp_path / "config.yaml").write_text(
        "\n".join(
            [
                "spec: agent/v1",
                "name: desk",
                "prompt: Help.",
                "memory:",
                "  customer: { provider: mem, scope: user, write: tool }",
                "  notes: { provider: mem, scope: agent, write: tool }",
            ]
        ),
        encoding="utf-8",
    )
    memory = InMemoryMemoryProvider()
    memory.seed("customer", "Prefers metric units.", ScopeKey("user", "u1"))
    memory.seed("customer", "Prefers imperial units.", ScopeKey("user", "u2"))
    memory.seed("notes", "Team note.", ScopeKey("agent", "desk"))
    agent = await create_agent(
        tmp_path / "config.yaml", ReferenceAdapter(ScriptedModel()), handlers=HandlerRegistry().memory("mem", memory)
    )
    mine = await agent.memories({"user": "u1"})
    assert list(mine) == ["customer"]
    assert [i.text for i in mine["customer"]] == ["Prefers metric units."]
    assert await agent.forget({"user": "u1"}) == {"customer": 1}
    assert [item.text for _, item in memory.all()] == ["Prefers imperial units.", "Team note."]


async def test_runs_after_recall_for_memories_withholding_a_denied_memorys_items(tmp_path: Path) -> None:
    (tmp_path / "config.yaml").write_text(
        "\n".join(
            [
                "spec: agent/v1",
                "name: desk",
                "prompt: Help.",
                "memory:",
                "  customer: { provider: mem, scope: user, write: tool }",
                "  notes: { provider: mem, scope: user, write: tool }",
                "guards:",
                "  after_recall:",
                "    - handler: deny-notes",
                "      match: { memory: notes }",
            ]
        ),
        encoding="utf-8",
    )
    memory = InMemoryMemoryProvider()
    memory.seed("customer", "Prefers metric units.", ScopeKey("user", "u1"))
    memory.seed("notes", "Secret note.", ScopeKey("user", "u1"))
    handlers = HandlerRegistry().memory("mem", memory).guard("deny-notes", lambda *_: "deny")
    agent = await create_agent(tmp_path / "config.yaml", ReferenceAdapter(ScriptedModel()), handlers=handlers)
    mine = await agent.memories({"user": "u1"})
    assert [i.text for i in mine["customer"]] == ["Prefers metric units."]
    assert mine["notes"] == []


async def test_fires_on_memory_forget_as_a_hook_that_cannot_block_the_deletion(tmp_path: Path) -> None:
    (tmp_path / "config.yaml").write_text(
        "\n".join(
            [
                "spec: agent/v1",
                "name: desk",
                "prompt: Help.",
                "memory:",
                "  customer: { provider: mem, scope: user, write: tool }",
                "hooks:",
                "  on_memory_forget:",
                "    - handler: record",
            ]
        ),
        encoding="utf-8",
    )
    memory = InMemoryMemoryProvider()
    memory.seed("customer", "Prefers metric units.", ScopeKey("user", "u1"))
    events: list[dict[str, Any]] = []
    handlers = HandlerRegistry().memory("mem", memory).hook("record", lambda event, _config: events.append(event.data))
    agent = await create_agent(tmp_path / "config.yaml", ReferenceAdapter(ScriptedModel()), handlers=handlers)
    assert await agent.forget({"user": "u1"}) == {"customer": 1}
    assert events == [{"scope": "user", "ids": "all", "count": 1}]


async def test_refuses_write_auto_on_a_provider_that_cannot_extract_and_an_unregistered_provider(
    tmp_path: Path,
) -> None:
    config = tmp_path / "config.yaml"
    config.write_text(
        "spec: agent/v1\nname: desk\nprompt: Help.\nmemory:\n  notes: { provider: mem, scope: agent, write: auto }\n",
        encoding="utf-8",
    )
    handlers = HandlerRegistry().memory("mem", InMemoryMemoryProvider())
    with pytest.raises(BindingError, match="cannot extract"):
        await create_agent(config, ReferenceAdapter(ScriptedModel()), handlers=handlers)
    with pytest.raises(AgentLoadError, match="unknown-provider"):
        await create_agent(config, ReferenceAdapter(ScriptedModel()))


class _LeakingMemoryProvider:
    """A buggy provider whose list() returns an item from a scope other than the one it was asked for."""

    async def recall(self, request: MemoryRequest, query: str, limit: int) -> list[MemoryItem]:
        return []

    async def remember(self, request: MemoryRequest, text: str) -> MemoryItem:
        return MemoryItem("x", text, datetime.now(UTC).isoformat(), request.scope)

    async def list(self, request: MemoryRequest) -> list[MemoryItem]:
        return [MemoryItem("m1", "u2's secret.", datetime.now(UTC).isoformat(), ScopeKey("user", "u2"))]

    async def forget(self, request: MemoryRequest, ids: list[str] | None = None) -> int:
        return 0


async def test_refuses_memories_when_a_buggy_provider_leaks_another_scopes_item_into_list(tmp_path: Path) -> None:
    (tmp_path / "config.yaml").write_text(
        "spec: agent/v1\nname: desk\nprompt: Help.\nmemory:\n  customer: { provider: mem, scope: user, write: tool }\n",
        encoding="utf-8",
    )
    handlers = HandlerRegistry().memory("mem", _LeakingMemoryProvider())
    agent = await create_agent(tmp_path / "config.yaml", ReferenceAdapter(ScriptedModel()), handlers=handlers)
    with pytest.raises(MemoryScopeError):
        await agent.memories({"user": "u1"})


async def test_keeps_scope_ids_that_differ_only_in_case_in_different_files(tmp_path: Path) -> None:
    provider = FileMemoryProvider(tmp_path)
    await provider.remember(request("UserA"), "UserA's fact.")
    await provider.remember(request("usera"), "usera's fact.")
    assert file_name("UserA").lower() != file_name("usera").lower()
    assert sorted(p.name for p in (tmp_path / "customer" / "user").iterdir()) == sorted(
        [f"{file_name('UserA')}.jsonl", "usera.jsonl"]
    )
    assert [i.text for i in await provider.list(request("UserA"))] == ["UserA's fact."]
    assert await provider.forget(request("usera")) == 1
    assert [i.text for i in await provider.list(request("UserA"))] == ["UserA's fact."]


async def test_never_returns_or_forgets_a_line_stored_under_another_scope_even_in_the_requested_scopes_file(
    tmp_path: Path,
) -> None:
    provider = FileMemoryProvider(tmp_path)
    await provider.remember(request("u1"), "u1's fact.")
    file = tmp_path / "customer" / "user" / "u1.jsonl"
    now = datetime.now(UTC).isoformat()
    foreign = {"id": "x", "text": "u2's fact.", "createdAt": now, "scope": {"scope": "user", "id": "u2"}}
    legacy = {"id": "y", "text": "Unowned fact.", "createdAt": now}
    with file.open("a", encoding="utf-8") as out:
        out.write(json.dumps(foreign) + "\n" + json.dumps(legacy) + "\n")
    assert [i.text for i in await provider.list(request("u1"))] == ["u1's fact."]
    assert [i.text for i in await provider.recall(request("u1"), "fact", 5)] == ["u1's fact."]
    assert await provider.forget(request("u1")) == 1
    assert [json.loads(line)["id"] for line in file.read_text(encoding="utf-8").strip().split("\n")] == ["x", "y"]


def test_never_brings_back_facts_a_concurrent_forget_deleted(tmp_path: Path) -> None:
    past = FileMemoryProvider(tmp_path, now=lambda: datetime(2000, 1, 1, tzinfo=UTC))
    provider = FileMemoryProvider(tmp_path)
    for round in range(25):
        scope = request(f"u{round}")
        asyncio.run(past.remember(scope, "Expired fact."))
        asyncio.run(provider.remember(scope, "Forgotten fact."))
        # remember drops the expired fact (a rewrite) while forget deletes everything, each on its own thread.
        remembering = threading.Thread(
            target=lambda s=scope: asyncio.run(provider.remember(replace(s, retention_ms=86_400_000), "New fact."))
        )
        forgetting = threading.Thread(target=lambda s=scope: asyncio.run(provider.forget(s)))
        remembering.start()
        forgetting.start()
        remembering.join()
        forgetting.join()
        left = [i.text for i in asyncio.run(provider.list(scope))]
        assert "Forgotten fact." not in left, f"round {round}: a forgotten fact came back: {left}"


async def test_never_shows_an_item_past_the_memorys_retention_in_memories_nor_hands_it_to_after_recall(
    tmp_path: Path,
) -> None:
    (tmp_path / "config.yaml").write_text(
        "\n".join(
            [
                "spec: agent/v1",
                "name: desk",
                "prompt: Help.",
                "memory:",
                "  customer: { provider: mem, scope: user, retention: 30d }",
                "hooks:",
                "  after_recall:",
                "    - handler: record",
            ]
        ),
        encoding="utf-8",
    )

    def now() -> datetime:
        return datetime(2020, 6, 1, tzinfo=UTC)

    memory = InMemoryMemoryProvider(now=now)
    memory.seed("customer", "Fresh fact.", ScopeKey("user", "u1"), created_at="2020-05-20T00:00:00.000Z")
    memory.seed("customer", "Expired fact.", ScopeKey("user", "u1"), created_at="2020-01-01T00:00:00.000Z")
    recalled: list[Any] = []
    handlers = (
        HandlerRegistry()
        .memory("mem", memory)
        .hook("record", lambda event, _config: recalled.append(event.data["items"]))
    )
    agent = await create_agent(tmp_path / "config.yaml", ReferenceAdapter(ScriptedModel()), handlers=handlers, now=now)
    assert [i.text for i in (await agent.memories({"user": "u1"}))["customer"]] == ["Fresh fact."]
    assert recalled == [["Fresh fact."]]
