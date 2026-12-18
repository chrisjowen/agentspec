"""Port of test/sessions.test.ts."""

import asyncio
import contextlib
import dataclasses
import json
import os
import tempfile
import time
from pathlib import Path
from typing import Any

import pytest

from crewcompose_adapter import (
    Capability,
    FileSessionStore,
    MemorySessionStore,
    SessionPlan,
    SessionResumeError,
    SessionStoreError,
    UnsupportedFeatureError,
    create_agent,
)
from crewcompose_adapter.conformance import ScriptedModel, session_store_conformance_test, turn_record
from crewcompose_adapter.sessions import file as file_store
from crewcompose_adapter.sessions.file import LOCK_STALE_S, file_name, hold_lock
from reference_adapter import CAPABILITIES, ReferenceAdapter

test_memory_store_conformance = session_store_conformance_test(MemorySessionStore)

_file_dir = {"current": ""}


def _open_file_store() -> FileSessionStore:
    _file_dir["current"] = tempfile.mkdtemp(prefix="crewcompose-sessions-")
    return FileSessionStore(_file_dir["current"])


test_file_store_conformance = session_store_conformance_test(
    _open_file_store, reopen=lambda: FileSessionStore(_file_dir["current"])
)


def _hold_lock_as(file: Path, token: str = "another-writer") -> Path:
    """Take `<file>.lock` as another writer would: its directory, holding that writer's token."""
    lock = Path(f"{file}.lock")
    lock.mkdir()
    (lock / token).touch()
    return lock / token


def _release(token: Path) -> None:
    """Release a lock taken with `_hold_lock_as` as its holder does: a waiter may already have renamed its own lock into place."""
    token.unlink(missing_ok=True)
    with contextlib.suppress(OSError):
        token.parent.rmdir()


async def test_lays_sessions_out_one_line_per_turn(tmp_path: Path) -> None:
    store = FileSessionStore(tmp_path)
    created = await store.create({"id": "s1", "agent": "desk", "params": {}})
    await store.append_turn(created["id"], created["generation"], turn_record(0))
    lines = (tmp_path / "desk" / "s1.jsonl").read_text("utf-8").rstrip().split("\n")
    assert len(lines) == 2
    assert json.loads(lines[0])["id"] == "s1"
    assert json.loads(lines[1])["index"] == 0
    assert (tmp_path / "@ids" / "s1").read_text("utf-8") == "desk"


async def test_keeps_session_ids_that_differ_only_in_case_in_different_files(tmp_path: Path) -> None:
    store = FileSessionStore(tmp_path)
    upper = await store.create({"id": "Abc", "agent": "desk", "params": {}})
    lower = await store.create({"id": "abc", "agent": "desk", "params": {}})
    await store.append_turn("Abc", upper["generation"], turn_record(0, input="upper"))
    await store.append_turn("abc", lower["generation"], turn_record(0, input="lower"))
    assert file_name("Abc").lower() != file_name("abc").lower()
    names = sorted(p.name for p in (tmp_path / "desk").iterdir() if p.name.endswith(".jsonl"))
    assert names == sorted([f"{file_name('Abc')}.jsonl", "abc.jsonl"])
    loaded_upper = await store.load("Abc")
    loaded_lower = await store.load("abc")
    assert loaded_upper is not None and loaded_upper.turns[0]["input"] == "upper"
    assert loaded_lower is not None and loaded_lower.turns[0]["input"] == "lower"


async def test_reserves_an_id_across_agents_a_session_file_no_reservation_names_is_not_found_by_it(
    tmp_path: Path,
) -> None:
    store = FileSessionStore(tmp_path)
    created = await store.create({"id": "s1", "agent": "desk", "params": {}})
    (tmp_path / "other").mkdir()
    header = {"version": 1, "id": "s1", "agent": "other", "params": {}, "createdAt": "2026-01-01T00:00:00.000Z"}
    (tmp_path / "other" / "s1.jsonl").write_text(json.dumps(header) + "\n", encoding="utf-8")
    await store.append_turn("s1", created["generation"], turn_record(0))
    loaded = await store.load("s1")
    assert loaded is not None and loaded.session["agent"] == "desk"
    await store.delete("s1")
    assert await store.load("s1") is None
    assert (tmp_path / "other" / "s1.jsonl").exists()


async def test_ignores_a_torn_last_line_and_the_next_turn_replaces_it(tmp_path: Path) -> None:
    store = FileSessionStore(tmp_path)
    created = await store.create({"id": "s1", "agent": "desk", "params": {}})
    await store.append_turn(created["id"], created["generation"], turn_record(0))
    with (tmp_path / "desk" / "s1.jsonl").open("a", encoding="utf-8") as out:
        out.write('{"version":1,"index":1,"inp')
    loaded = await store.load("s1")
    assert loaded is not None and len(loaded.turns) == 1
    await store.append_turn("s1", created["generation"], turn_record(1))
    loaded = await store.load("s1")
    assert loaded is not None and loaded.turns == [turn_record(0), turn_record(1)]


async def test_reports_a_damaged_line_in_the_middle_as_corrupt(tmp_path: Path) -> None:
    store = FileSessionStore(tmp_path)
    await store.create({"id": "s1", "agent": "desk", "params": {}})
    file = tmp_path / "desk" / "s1.jsonl"
    file.write_text(file.read_text("utf-8") + "not json\n", encoding="utf-8")
    with pytest.raises(SessionStoreError) as caught:
        await store.load("s1")
    assert caught.value.code == "corrupt"


async def test_recovers_the_complete_turns_when_a_torn_last_line_stops_part_way_through_a_character(
    tmp_path: Path,
) -> None:
    store = FileSessionStore(tmp_path)
    created = await store.create({"id": "s1", "agent": "desk", "params": {}})
    await store.append_turn("s1", created["generation"], turn_record(0, input="café"))
    torn = '{"version":1,"index":1,"input":"café'.encode()
    with (tmp_path / "desk" / "s1.jsonl").open("ab") as out:
        out.write(torn[:-1])
    loaded = await store.load("s1")
    assert loaded is not None and loaded.turns == [turn_record(0, input="café")]
    await store.append_turn("s1", created["generation"], turn_record(1))
    loaded = await store.load("s1")
    assert loaded is not None and loaded.turns == [turn_record(0, input="café"), turn_record(1)]


async def test_reports_a_complete_line_that_is_not_utf8_as_corrupt(tmp_path: Path) -> None:
    store = FileSessionStore(tmp_path)
    await store.create({"id": "s1", "agent": "desk", "params": {}})
    with (tmp_path / "desk" / "s1.jsonl").open("ab") as out:
        out.write(b'{"input":"caf\xff"}\n')
    with pytest.raises(SessionStoreError) as caught:
        await store.load("s1")
    assert caught.value.code == "corrupt"


async def test_create_waits_for_the_lock_another_writer_holds_on_the_session_file(tmp_path: Path) -> None:
    store = FileSessionStore(tmp_path)
    file = tmp_path / "desk" / "s1.jsonl"
    (tmp_path / "desk").mkdir(parents=True)
    token = _hold_lock_as(file)
    creating = asyncio.create_task(store.create({"id": "s1", "agent": "desk", "params": {}}))
    await asyncio.sleep(0.05)
    assert not creating.done()
    assert not file.exists()
    _release(token)
    await creating
    assert file.exists()


async def test_delete_waits_for_the_lock_append_turn_holds(tmp_path: Path) -> None:
    store = FileSessionStore(tmp_path)
    created = await store.create({"id": "s1", "agent": "desk", "params": {}})
    file = tmp_path / "desk" / "s1.jsonl"
    token = _hold_lock_as(file)
    deleting = asyncio.create_task(store.delete(created["id"]))
    await asyncio.sleep(0.05)
    assert not deleting.done()
    assert file.exists()
    _release(token)
    await deleting
    assert not file.exists()


async def test_append_turn_does_not_recreate_a_session_file_deleted_while_it_waited_for_the_lock(
    tmp_path: Path,
) -> None:
    store = FileSessionStore(tmp_path)
    created = await store.create({"id": "s1", "agent": "desk", "params": {}})
    file = tmp_path / "desk" / "s1.jsonl"
    token = _hold_lock_as(file)
    appending = asyncio.create_task(store.append_turn(created["id"], created["generation"], turn_record(0)))
    await asyncio.sleep(0.05)
    file.unlink()
    _release(token)
    with pytest.raises(SessionStoreError) as caught:
        await appending
    assert caught.value.code == "not-found"
    assert not file.exists()


async def test_rejects_an_append_whose_generation_predates_a_delete_and_recreate_while_it_waited_for_the_lock(
    tmp_path: Path,
) -> None:
    store = FileSessionStore(tmp_path)
    first = await store.create({"id": "s1", "agent": "desk", "params": {}})
    file = tmp_path / "desk" / "s1.jsonl"
    token = _hold_lock_as(file)
    appending = asyncio.create_task(store.append_turn("s1", first["generation"], turn_record(0)))
    await asyncio.sleep(0.05)
    # Simulate a concurrent delete() and create() for the same id finishing while append_turn still waits for the lock.
    file.unlink()
    (tmp_path / "@ids" / "s1").unlink()
    with (tmp_path / "@ids" / "s1").open("x", encoding="utf-8") as out:
        out.write("desk")
    second_generation = "regenerated"
    header = {
        "version": 1,
        "id": "s1",
        "agent": "desk",
        "params": {},
        "generation": second_generation,
        "createdAt": "2026-01-02T00:00:00.000Z",
    }
    file.write_text(json.dumps(header) + "\n", encoding="utf-8")
    _release(token)
    with pytest.raises(SessionStoreError) as caught:
        await appending
    assert caught.value.code == "not-found"
    loaded = await store.load("s1")
    assert loaded is not None and loaded.session["generation"] == second_generation
    assert loaded.turns == []


async def test_hold_lock_lets_exactly_one_of_many_waiters_reclaim_a_stale_lock(tmp_path: Path) -> None:
    file = tmp_path / "s1.jsonl"
    stale = time.time() - LOCK_STALE_S - 5
    os.utime(_hold_lock_as(file, "crashed-writer"), (stale, stale))
    inside = most = 0
    order: list[int] = []

    async def write(i: int) -> None:
        nonlocal inside, most
        async with hold_lock(file):
            inside += 1
            most = max(most, inside)
            await asyncio.sleep(0.02)
            order.append(i)
            inside -= 1

    await asyncio.gather(*(write(i) for i in range(5)))
    assert most == 1, "only one writer holds the lock at a time"
    assert len(order) == 5
    assert not Path(f"{file}.lock").exists(), "the last holder released the lock"
    assert os.listdir(tmp_path) == [], "no staged lock is left behind"


async def test_hold_lock_renews_while_the_critical_section_blocks_the_event_loop_and_releases_only_its_own_token(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(file_store, "LOCK_REFRESH_S", 0.1)
    file = tmp_path / "s1.jsonl"
    lock = Path(f"{file}.lock")
    async with hold_lock(file):
        [owner] = os.listdir(lock)
        mtime_before = os.stat(lock / owner).st_mtime
        # Synchronous work, as append_turn and delete do: the event loop cannot run while it lasts.
        time.sleep(0.5)
        assert os.listdir(lock) == [owner], "the owner token must not change across a renewal"
        assert os.stat(lock / owner).st_mtime > mtime_before, (
            "expected the lock's token to be touched while the loop was blocked"
        )

        # Simulate another writer having reclaimed the lock (e.g. after judging it stale) while this call still thinks it holds it.
        (lock / owner).unlink()
        lock.rmdir()
        _hold_lock_as(file)
    assert os.listdir(lock) == ["another-writer"], "release must not remove a lock that another writer now holds"


CONFIG = "spec: agent/v1\nname: desk\nprompt: Be helpful.\n"


class _Watching(ReferenceAdapter):
    """The reference harness with its own capabilities, recording each plan's prompt and history."""

    def __init__(self, model: ScriptedModel, resume: Capability, plans: list[dict[str, Any]] | None = None) -> None:
        super().__init__(model)
        self.capabilities = {**CAPABILITIES, "sessions.resume": resume}
        self.plans = plans if plans is not None else []

    async def create_session(self, plan: SessionPlan) -> Any:
        self.plans.append({"prompt": plan.prompt, "history": len(plan.history)})
        return await super().create_session(plan)


async def test_puts_the_transcript_in_the_prompt_for_a_harness_that_cannot_be_seeded(tmp_path: Path) -> None:
    (tmp_path / "config.yaml").write_text(CONFIG, encoding="utf-8")
    model = ScriptedModel()
    adapter = _Watching(model, Capability("emulated", "In the prompt."))
    first = await create_agent(tmp_path / "config.yaml", adapter, sessions=FileSessionStore(tmp_path / "sessions"))
    model.push([{"text": "Hello Ada."}])
    session = await first.start_session()
    await session.turn("My name is Ada.")
    await session.close()

    second = await create_agent(tmp_path / "config.yaml", adapter, sessions=FileSessionStore(tmp_path / "sessions"))
    resumed = await second.resume_session(session.id)
    assert resumed.resumed is True
    assert adapter.plans[1]["history"] == 0
    assert "## Conversation so far" in adapter.plans[1]["prompt"]
    assert "User: My name is Ada.\n\nAssistant: Hello Ada." in adapter.plans[1]["prompt"]


async def test_refuses_a_harness_that_cannot_resume_another_agents_session_and_a_different_identity(
    tmp_path: Path,
) -> None:
    (tmp_path / "config.yaml").write_text(CONFIG, encoding="utf-8")
    (tmp_path / "other.yaml").write_text(CONFIG.replace("desk", "other"), encoding="utf-8")
    sessions = MemorySessionStore()
    model = ScriptedModel()
    agent = await create_agent(tmp_path / "config.yaml", ReferenceAdapter(model), sessions=sessions)
    session = await agent.start_session(identity={"user": "u1"})
    await session.close()
    with pytest.raises(SessionResumeError):
        await agent.resume_session(session.id, identity={"user": "u2"})
    other = await create_agent(tmp_path / "other.yaml", ReferenceAdapter(model), sessions=sessions)
    with pytest.raises(SessionResumeError, match='belongs to agent "desk"'):
        await other.resume_session(session.id)
    stuck = await create_agent(
        tmp_path / "config.yaml", _Watching(model, Capability("unsupported", "No.")), sessions=sessions
    )
    with pytest.raises(UnsupportedFeatureError):
        await stuck.resume_session(session.id)
    with pytest.raises(SessionStoreError) as caught:
        await agent.resume_session("missing")
    assert caught.value.code == "not-found"


async def test_refuses_to_resume_when_only_one_side_of_the_agent_hash_is_known(tmp_path: Path) -> None:
    (tmp_path / "config.yaml").write_text(CONFIG, encoding="utf-8")
    sessions = MemorySessionStore()
    model = ScriptedModel()
    agent = await create_agent(tmp_path / "config.yaml", ReferenceAdapter(model), sessions=sessions)
    assert agent.definition.hash is not None
    session = await agent.start_session()
    await session.close()
    without_hash = dataclasses.replace(agent.definition, hash=None)
    bare = await create_agent(without_hash, ReferenceAdapter(model), sessions=sessions)
    with pytest.raises(SessionResumeError, match="agent file changed"):
        await bare.resume_session(session.id)
    resumed = await bare.resume_session(session.id, allow_changed=True)
    assert resumed.resumed is True


async def test_records_tool_calls_guard_verdicts_and_the_host_redaction_in_each_turn(tmp_path: Path) -> None:
    (tmp_path / "config.yaml").write_text(
        CONFIG
        + "tools:\n  echo: { type: function, description: Echo., parameters: { type: object, properties: { text: { type: string } } } }\n",
        encoding="utf-8",
    )
    sessions = MemorySessionStore()
    model = ScriptedModel()
    agent = await create_agent(
        tmp_path / "config.yaml",
        ReferenceAdapter(model),
        sessions=sessions,
        tools={"echo": lambda args, _ctx: f"echo: {args['text']}"},
        redact=lambda turn: {**turn, "input": turn["input"].replace("Ada", "[name]")},
    )
    model.push([{"tool_calls": [{"name": "echo", "args": {"text": "hi"}}]}, {"text": "Done."}])
    session = await agent.start_session()
    await session.turn("I am Ada.")
    stored = await sessions.load(session.id)
    assert stored is not None
    turn = stored.turns[0]
    assert turn["input"] == "I am [name]."
    assert turn["toolCalls"] == [
        {"tool": "echo", "args": {"text": "hi"}, "verdict": "allow", "result": "echo: hi", "resultVerdict": "allow"}
    ]
    assert turn["output"] == "Done."


async def test_stores_a_turn_a_limit_refuses_like_a_denied_one_and_a_session_a_limit_ended_cannot_be_resumed(
    tmp_path: Path,
) -> None:
    (tmp_path / "config.yaml").write_text(
        f"{CONFIG}limits: {{ max_turns: 1, on_exceeded: end_session }}\n", encoding="utf-8"
    )
    sessions = MemorySessionStore()
    model = ScriptedModel()
    agent = await create_agent(tmp_path / "config.yaml", ReferenceAdapter(model), sessions=sessions)
    model.push([{"text": "One.", "usage": {"cost_usd": 0.25}}])
    session = await agent.start_session()
    assert (await session.turn("first")).status == "ok"
    refused = await session.turn("second")
    assert (refused.status, refused.ended) == ("limit-exceeded", True)
    await session.close()
    stored = await sessions.load(session.id)
    assert stored is not None
    assert [(t["status"], t.get("reason"), t["ended"], t.get("costUsd")) for t in stored.turns] == [
        ("ok", None, False, 0.25),
        ("limit-exceeded", "limit-exceeded: max_turns", True, None),
    ]
    assert (stored.turns[0].get("counters") or {}).get("costUsd") == 0.25
    assert stored.session["status"] == "ended"
    with pytest.raises(SessionResumeError, match="has ended"):
        await agent.resume_session(session.id)


async def test_resumes_a_session_with_its_stored_counters_so_a_budget_is_not_reset(tmp_path: Path) -> None:
    (tmp_path / "config.yaml").write_text(f"{CONFIG}limits: {{ max_turns: 2 }}\n", encoding="utf-8")
    sessions = MemorySessionStore()
    model = ScriptedModel()
    agent = await create_agent(tmp_path / "config.yaml", ReferenceAdapter(model), sessions=sessions)
    model.push([{"text": "One."}, {"text": "Two."}])
    session = await agent.start_session()
    await session.turn("first")
    await session.close()
    resumed = await agent.resume_session(session.id)
    assert resumed.counters.turns == 1
    assert (await resumed.turn("second")).status == "ok"
    third = await resumed.turn("third")
    assert (third.status, third.limit) == ("limit-exceeded", "max_turns")
