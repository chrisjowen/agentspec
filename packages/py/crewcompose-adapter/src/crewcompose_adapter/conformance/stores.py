"""The SessionStore conformance cases: the same cases every store (the memory and file stores here, and any optional backend package) must pass.

from crewcompose_adapter.conformance import session_store_conformance_test
test_my_store = session_store_conformance_test(lambda: MyStore(...), reopen=lambda: MyStore(...))
"""

from __future__ import annotations

import asyncio
import inspect
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Any

from ..clock import iso
from ..sessions.types import SessionStore, SessionStoreError, TurnRecord
from .scripted import _check

#: Makes the store under test: a fresh store for `open_store`, the same data seen by a new instance for `reopen` (a restart).
StoreFactory = Callable[[], "SessionStore | Awaitable[SessionStore]"]


def turn_record(index: int, **extra: Any) -> TurnRecord:
    """A turn record for tests."""
    turn: TurnRecord = {
        "version": 1,
        "index": index,
        "at": iso(datetime(2026, 1, 1, tzinfo=UTC) + timedelta(seconds=index)),
        "input": f"input {index}",
        "status": "ok",
        "output": f"output {index}",
        "ended": False,
        "toolCalls": [],
        "events": [],
    }
    turn.update(extra)  # type: ignore[typeddict-item]
    return turn


async def _make(factory: StoreFactory) -> SessionStore:
    store = factory()
    return await store if inspect.isawaitable(store) else store


async def _rejects(code: str, action: Awaitable[Any]) -> None:
    try:
        await action
    except SessionStoreError as error:
        _check(error.code == code, f"expected a {code} SessionStoreError, got {error.code}: {error}")
        return
    _check(False, f"expected a {code} SessionStoreError")


async def _creates_and_loads(store: SessionStore) -> None:
    created = await store.create(
        {"agent": "desk", "params": {"tier": "pro"}, "identity": {"user": "u1"}, "agentHash": "sha256-a"}
    )
    _check(created["version"] == 1 and created["turns"] == 0 and created["status"] == "active", f"created {created}")
    await store.append_turn(created["id"], created["generation"], turn_record(0))
    await store.append_turn(created["id"], created["generation"], turn_record(1))
    loaded = await store.load(created["id"])
    _check(loaded is not None, "the session should load")
    assert loaded is not None
    _check(loaded.turns == [turn_record(0), turn_record(1)], f"turns {loaded.turns}")
    _check(loaded.session["turns"] == 2, f"turn count {loaded.session['turns']}")
    _check(loaded.session["updatedAt"] == turn_record(1)["at"], f"updatedAt {loaded.session['updatedAt']}")
    _check(loaded.session["params"] == {"tier": "pro"}, f"params {loaded.session['params']}")
    _check(loaded.session.get("identity") == {"user": "u1"}, f"identity {loaded.session.get('identity')}")
    _check(loaded.session.get("agentHash") == "sha256-a", f"agentHash {loaded.session.get('agentHash')}")


async def _keeps_a_given_id(store: SessionStore) -> None:
    created = await store.create({"id": "fixed id/1", "agent": "desk", "params": {}})
    _check(created["id"] == "fixed id/1", f"id {created['id']}")
    await _rejects("conflict", store.create({"id": "fixed id/1", "agent": "other", "params": {}}))


async def _creates_one_of_two_at_once(store: SessionStore) -> None:
    results = await asyncio.gather(
        *(store.create({"id": "raced", "agent": agent, "params": {}}) for agent in ("alpha", "beta")),
        return_exceptions=True,
    )
    created = [r for r in results if not isinstance(r, BaseException)]
    _check(len(created) == 1, f"exactly one create should succeed: {results}")
    refused = [r for r in results if isinstance(r, BaseException)]
    _check(
        all(isinstance(r, SessionStoreError) and r.code == "conflict" for r in refused),
        f"the other should be a conflict: {refused}",
    )
    await store.append_turn("raced", created[0]["generation"], turn_record(0))
    loaded = await store.load("raced")
    _check(
        loaded is not None and loaded.session["agent"] == created[0]["agent"], "the session should be the one created"
    )
    listed = [s["agent"] for s in await store.list() if s["id"] == "raced"]
    _check(listed == [created[0]["agent"]], f"exactly one session should be listed: {listed}")


async def _appends_idempotently(store: SessionStore) -> None:
    created = await store.create({"agent": "desk", "params": {}})
    id, generation = created["id"], created["generation"]
    await store.append_turn(id, generation, turn_record(0))
    await store.append_turn(id, generation, turn_record(0))
    await _rejects("conflict", store.append_turn(id, generation, turn_record(0, output="different")))
    await _rejects("conflict", store.append_turn(id, generation, turn_record(2)))
    loaded = await store.load(id)
    _check(loaded is not None and len(loaded.turns) == 1, "exactly one turn should be stored")


async def _retry_in_another_order(store: SessionStore) -> None:
    created = await store.create({"agent": "desk", "params": {}})
    id, generation = created["id"], created["generation"]
    call = {"tool": "look", "args": {"query": "q", "options": {"limit": 2, "tags": ["a", "b"]}}, "verdict": "allow"}
    await store.append_turn(id, generation, turn_record(0, toolCalls=[call]))
    reordered: Any = dict(reversed(turn_record(0).items()))
    reordered["toolCalls"] = [
        {"verdict": "allow", "args": {"options": {"tags": ["a", "b"], "limit": 2}, "query": "q"}, "tool": "look"}
    ]
    await store.append_turn(id, generation, reordered)
    reordered["toolCalls"] = [{**call, "args": {"query": "q", "options": {"limit": 2, "tags": ["b", "a"]}}}]
    await _rejects("conflict", store.append_turn(id, generation, reordered))
    loaded = await store.load(id)
    _check(loaded is not None and len(loaded.turns) == 1, "exactly one turn should be stored")


async def _unknown_session(store: SessionStore) -> None:
    await _rejects("not-found", store.append_turn("nope", "g1", turn_record(0)))
    _check(await store.load("nope") is None, "an unknown session should load as None")


async def _stale_generation_after_recreate(store: SessionStore) -> None:
    first = await store.create({"id": "reused-gen", "agent": "desk", "params": {}})
    await store.delete("reused-gen")
    second = await store.create({"id": "reused-gen", "agent": "desk", "params": {}})
    _check(first["generation"] != second["generation"], "a recreated session should get a new generation")
    await _rejects("not-found", store.append_turn("reused-gen", first["generation"], turn_record(0)))
    await store.append_turn("reused-gen", second["generation"], turn_record(0))
    loaded = await store.load("reused-gen")
    _check(loaded is not None and len(loaded.turns) == 1, "the append with the current generation should succeed")


async def _marks_ended(store: SessionStore) -> None:
    created = await store.create({"agent": "desk", "params": {}})
    await store.append_turn(created["id"], created["generation"], turn_record(0, ended=True))
    loaded = await store.load(created["id"])
    _check(loaded is not None and loaded.session["status"] == "ended", "the session should be ended")


async def _lists(store: SessionStore) -> None:
    a = await store.create({"agent": "alpha", "params": {}})
    b = await store.create({"agent": "beta", "params": {}})
    c = await store.create({"agent": "alpha", "params": {}})
    await store.append_turn(a["id"], a["generation"], turn_record(0, at="2026-01-01T00:00:03.000Z"))
    await store.append_turn(b["id"], b["generation"], turn_record(0, at="2026-01-01T00:00:02.000Z"))
    await store.append_turn(c["id"], c["generation"], turn_record(0, at="2026-01-01T00:00:01.000Z"))
    a, b, c = a["id"], b["id"], c["id"]
    ids = [s["id"] for s in await store.list() if s["id"] in (a, b, c)]
    _check(ids == [a, b, c], f"newest first: {ids}")
    alpha = [s["id"] for s in await store.list(agent="alpha")]
    _check(alpha == [a, c], f"by agent: {alpha}")
    before = [s["id"] for s in await store.list(agent="alpha", before="2026-01-01T00:00:02.000Z")]
    _check(before == [c], f"before a time: {before}")
    _check(len(await store.list(limit=1)) == 1, "up to a limit")


async def _deletes(store: SessionStore) -> None:
    created = await store.create({"agent": "desk", "params": {}})
    id = created["id"]
    await store.append_turn(id, created["generation"], turn_record(0))
    await store.delete(id)
    await store.delete(id)
    _check(await store.load(id) is None, "a deleted session should not load")
    _check(not any(s["id"] == id for s in await store.list()), "a deleted session should not be listed")
    # A deleted id is free again, for any agent.
    await store.create({"id": "reused", "agent": "desk", "params": {}})
    await store.delete("reused")
    await store.create({"id": "reused", "agent": "other", "params": {}})
    reused = await store.load("reused")
    _check(reused is not None and reused.session["agent"] == "other", "a deleted id should be free for another agent")


async def _concurrent_appends(store: SessionStore) -> None:
    created = await store.create({"agent": "desk", "params": {}})
    id, generation = created["id"], created["generation"]
    results = await asyncio.gather(
        *(store.append_turn(id, generation, turn_record(i)) for i in range(4)), return_exceptions=True
    )
    loaded = await store.load(id)
    assert loaded is not None
    _check([t["index"] for t in loaded.turns] == list(range(len(loaded.turns))), "stored turns are contiguous")
    _check(
        sum(1 for r in results if not isinstance(r, BaseException)) == len(loaded.turns),
        "every append that succeeded is stored",
    )


_CASES: dict[str, Callable[[SessionStore], Awaitable[None]]] = {
    "creates a session and loads it with its turns in order": _creates_and_loads,
    "keeps a given id, and refuses a second session with it": _keeps_a_given_id,
    "creates only one of two sessions given the same id at once, by different agents": _creates_one_of_two_at_once,
    "appends idempotently by turn index and refuses a turn out of order": _appends_idempotently,
    "takes a retried turn with its object members in another order as the same turn, but not reordered array items": _retry_in_another_order,
    "refuses a turn for an unknown session and loads nothing for one": _unknown_session,
    "refuses a turn whose generation predates a delete and re-create under the same id, even at turn 0": _stale_generation_after_recreate,
    "marks a session ended by its last turn": _marks_ended,
    "lists sessions newest first, by agent, before a time and up to a limit": _lists,
    "deletes a session for good, and deleting an unknown one does nothing": _deletes,
    "keeps turns in order when they are appended at once": _concurrent_appends,
}

_DURABLE = "is durable: a reopened store sees every session and turn"


async def _durable(open_store: StoreFactory, reopen: StoreFactory) -> None:
    store = await _make(open_store)
    _check(store.durable is True, "the store should be durable")
    created = await store.create({"agent": "desk", "params": {"a": 1}})
    id, generation = created["id"], created["generation"]
    await store.append_turn(id, generation, turn_record(0))
    again = await _make(reopen)
    loaded = await again.load(id)
    _check(loaded is not None and loaded.turns == [turn_record(0)], "the reopened store should see the session")
    await again.append_turn(id, generation, turn_record(1))
    seen = await store.load(id)
    _check(seen is not None and len(seen.turns) == 2, "the first store should see the turn the reopened one appended")


async def run_session_store_case(case: str, open_store: StoreFactory, reopen: StoreFactory | None = None) -> None:
    """Run one SessionStore conformance case by name, raising ConformanceFailure on any mismatch."""
    if case == _DURABLE:
        assert reopen is not None
        await _durable(open_store, reopen)
        return
    await _CASES[case](await _make(open_store))


def session_store_cases(durable: bool) -> list[str]:
    """The case names a store runs: every case, plus the durability case for a store that can be reopened."""
    return [*_CASES, *([_DURABLE] if durable else [])]


def session_store_conformance_test(
    open_store: StoreFactory, *, reopen: StoreFactory | None = None
) -> Callable[..., Any]:
    """A pytest test, parametrized over every SessionStore case, for one store. Assign it to a `test_*` name.

    `reopen` makes a new store instance over the same data as the last `open_store`, for durable stores; omit it for stores that are not.
    """
    import pytest

    @pytest.mark.parametrize("case", session_store_cases(reopen is not None))
    async def test(case: str) -> None:
        await run_session_store_case(case, open_store, reopen)

    return test
