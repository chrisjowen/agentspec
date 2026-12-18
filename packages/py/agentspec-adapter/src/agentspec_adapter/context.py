"""Context policies (agent/v1 §5.5): what happens when a conversation nears the model's context window."""

from __future__ import annotations

import inspect
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal, TypeAlias

from .fallback import ModelError

if TYPE_CHECKING:
    from .policy import Policy


@dataclass(frozen=True, slots=True)
class ContextThreshold:
    """When the policy applies: a share of the active window (0 to 1), or a token count."""

    share: float | None = None
    tokens: int | None = None


@dataclass(frozen=True, slots=True)
class ContextKeep:
    first_turns: int = 1
    last_turns: int = 2
    tools: list[str] = field(default_factory=list)


@dataclass(frozen=True, slots=True)
class ModelSummarizer:
    """`summarizer: { prefer }`: a model chosen like `prefer` writes the summary."""

    prefer: list[str]


@dataclass(frozen=True, slots=True)
class HandlerSummarizer:
    """`summarizer: { handler, with }`: a summariser the host registers by name."""

    handler: str
    with_: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class ContextPolicy:
    """`model.context`, parsed."""

    strategy: Literal["compact", "truncate", "fail"]
    at: ContextThreshold = field(default_factory=lambda: ContextThreshold(share=0.8))
    keep: ContextKeep = field(default_factory=ContextKeep)
    summarizer: ModelSummarizer | HandlerSummarizer | None = None
    max_compactions: int | None = None


@dataclass(frozen=True, slots=True)
class TranscriptItem:
    """One item of what the model sees, as an adapter hands its history to the policy.

    `turn` is the user turn it belongs to (1-based). The system prompt and skills are not
    items: they are always kept.
    """

    kind: Literal["user", "assistant", "tool", "summary", "marker"]
    text: str
    turn: int
    #: The tool, for `tool` items.
    tool: str | None = None


#: A summariser the host registers by name (`summarizer: { handler }`), bound when the agent loads.
Summarizer: TypeAlias = Callable[[list[TranscriptItem], dict[str, Any]], "str | Awaitable[str]"]

#: How an adapter summarises with a model: the families to prefer (None: the active model).
ModelSummarize: TypeAlias = Callable[[list[TranscriptItem], "list[str] | None"], Awaitable[str]]


def parse_context_policy(raw: dict[str, Any], tokens: Callable[[int | str], int]) -> ContextPolicy:
    """Parse a validated `model.context` block."""
    keep = raw.get("keep") if isinstance(raw.get("keep"), dict) else {}
    at = raw.get("at", "80%")
    summarizer = raw.get("summarizer") if isinstance(raw.get("summarizer"), dict) else {}
    chosen: ModelSummarizer | HandlerSummarizer | None = None
    if summarizer.get("prefer"):
        chosen = ModelSummarizer([str(f) for f in summarizer["prefer"]])
    elif summarizer.get("handler"):
        chosen = HandlerSummarizer(str(summarizer["handler"]), dict(summarizer.get("with") or {}))
    return ContextPolicy(
        strategy=raw["strategy"],
        at=ContextThreshold(share=int(at[:-1]) / 100) if isinstance(at, str) and at.endswith("%") else ContextThreshold(tokens=tokens(at)),
        keep=ContextKeep(keep.get("first_turns", 1), keep.get("last_turns", 2), list(keep.get("tools") or [])),
        summarizer=chosen,
        max_compactions=raw["max_compactions"] if isinstance(raw.get("max_compactions"), int) else None,
    )


class ContextManager:
    """A session's context policy.

    Before each model call the adapter hands it the history and the tokens the call would
    send; past the threshold it truncates, compacts (with `before_compaction` and
    `after_compaction` guarding the summary) or fails with `context_exceeded`, which
    fallback (§5.4) may answer with a larger model.
    """

    def __init__(self, policy: ContextPolicy, events: Policy, summarizers: dict[str, Summarizer]) -> None:
        self.policy = policy
        self._events = events
        self._summarizers = summarizers
        #: Compactions so far in the session.
        self.compactions = 0

    def reached(self, tokens: int, window: int | None) -> bool:
        """Whether a call sending `tokens` to a model with `window` tokens reaches the threshold."""
        at = self.policy.at
        if at.tokens is not None:
            return tokens >= at.tokens
        return window is not None and tokens >= (at.share or 0) * window

    async def apply(
        self, items: list[TranscriptItem], tokens: int, window: int | None, summarize: ModelSummarize
    ) -> list[TranscriptItem]:
        """Apply the policy: the items to send instead, or a `context_exceeded` ModelError."""
        if not self.reached(tokens, window):
            return items
        strategy, max_compactions = self.policy.strategy, self.policy.max_compactions

        def fail(why: str) -> ModelError:
            return ModelError("context_exceeded", f"the conversation reached the context threshold ({tokens} tokens): {why}")

        if strategy == "fail":
            raise fail("model.context.strategy is fail")
        removable = self._removable(items)
        if not removable:
            raise fail("everything left is kept")
        if strategy == "truncate":
            def marker(run: list[TranscriptItem], turn: int) -> TranscriptItem:
                return TranscriptItem("marker", f"[{len(run)} earlier item{'' if len(run) == 1 else 's'} dropped to fit the context window]", turn)

            return self._replace(items, removable, marker)
        if max_compactions is not None and self.compactions >= max_compactions:
            raise fail(f"max_compactions ({max_compactions}) reached")
        chosen = [items[i] for i in removable]
        data: dict[str, Any] = {"items": chosen, "tokens": tokens}
        if window is not None:
            data["window"] = window
        before = await self._events.evaluate("before_compaction", data)
        if before.verdict == "deny":
            raise fail(f"before_compaction denied: {before.reason or 'denied'}")
        summarizer = self.policy.summarizer
        if isinstance(summarizer, HandlerSummarizer):
            summary = self._summarizers[summarizer.handler](chosen, summarizer.with_)
            summary = await summary if inspect.isawaitable(summary) else summary
        else:
            summary = await summarize(chosen, summarizer.prefer if summarizer is not None else None)
        after = await self._events.evaluate("after_compaction", {"summary": summary, "replaced": len(chosen)})
        if after.verdict == "deny":
            raise fail(f"after_compaction denied: {after.reason or 'denied'}")
        self.compactions += 1
        return self._replace(items, removable, lambda _run, turn: TranscriptItem("summary", summary, turn))

    def _removable(self, items: list[TranscriptItem]) -> list[int]:
        """Indexes of the items neither `keep` nor the policy protects."""
        keep = self.policy.keep
        last = max([0, *(item.turn for item in items)])
        return [
            i
            for i, item in enumerate(items)
            if keep.first_turns < item.turn <= last - keep.last_turns
            and not (item.kind == "tool" and item.tool is not None and item.tool in keep.tools)
        ]

    @staticmethod
    def _replace(
        items: list[TranscriptItem], removed: list[int], build: Callable[[list[TranscriptItem], int], TranscriptItem]
    ) -> list[TranscriptItem]:
        """Replace each contiguous run of `removed` indices with one item built from that run."""
        gone = set(removed)
        out: list[TranscriptItem] = []
        i = 0
        while i < len(items):
            if i not in gone:
                out.append(items[i])
                i += 1
                continue
            start = i
            while i < len(items) and i in gone:
                i += 1
            run = items[start:i]
            out.append(build(run, run[0].turn))
        return out
