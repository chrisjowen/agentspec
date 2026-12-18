"""Port of test/context.test.ts: ContextManager's compaction splice."""

from __future__ import annotations

from types import SimpleNamespace

from crewcompose_adapter import ContextManager, ContextPolicy, HandlerRegistry, Policy, SessionInfo, TranscriptItem
from crewcompose_adapter.context import ContextKeep, ContextThreshold

SESSION = SessionInfo(id="s", agent="a", params={})


async def test_compacts_a_non_contiguous_removable_range_into_one_summary() -> None:
    policy = ContextPolicy(strategy="compact", at=ContextThreshold(share=0.8), keep=ContextKeep(1, 1, ["echo"]))
    events = Policy(SimpleNamespace(hooks={}, guards={}), SESSION, HandlerRegistry())
    manager = ContextManager(policy, events, {})
    items = [
        TranscriptItem("user", "The task statement.", 1),
        TranscriptItem("assistant", "Understood.", 1),
        TranscriptItem("user", "Second turn input.", 2),
        TranscriptItem("tool", "echo: pinned-fact", 2, "echo"),
        TranscriptItem("tool", "add: 42", 2, "add"),
        TranscriptItem("assistant", "Second turn answer.", 2),
        TranscriptItem("user", "Third turn input.", 3),
    ]

    async def summarize(_chosen: list[TranscriptItem], _prefer: list[str] | None) -> str:
        return "[the summary]"

    out = await manager.apply(items, 900, 1000, summarize)

    assert [item.kind for item in out] == ["user", "assistant", "summary", "tool", "user"]
    assert sum(1 for item in out if item.kind == "summary") == 1
    assert out[3].tool == "echo"
