"""Runs, scores and the exporter interface."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol, TypeAlias

import httpx


@dataclass(slots=True)
class Score:
    """One evaluation score: a named number, optionally with why."""

    name: str
    value: float
    comment: str | None = None


@dataclass(slots=True)
class RunVersions:
    """Which prompt and model produced a run. Hashes are `sha256-<hex>`, as in lock files."""

    #: The prompt template's content hash.
    prompt_sha256: str
    #: The agent file's own `version`.
    agent: str | None = None
    #: The `prompt_ref`, and its locked integrity when it has one.
    prompt_ref: str | None = None
    prompt_integrity: str | None = None
    #: The hash of the lock file the agent's parts were held to.
    lock: str | None = None
    #: What the file asked for, and the models the harness reported answering.
    model_prefer: list[str] | None = None
    model_reasoning: str | None = None
    models_used: list[str] = field(default_factory=list)


@dataclass(slots=True)
class RunRecord:
    """One finished run, as every exporter receives it."""

    #: The session's id (a crew member's is `<crew run>:<member>`).
    id: str
    name: str
    agent: str
    #: The MLflow experiment, W&B project or Langfuse tag.
    experiment: str
    started_at: float
    ended_at: float
    versions: RunVersions
    #: `finished`; `failed` when a crew run failed; `denied` when a guard ended or refused the session.
    status: Literal["finished", "failed", "denied"] = "finished"
    #: The crew run or parent session this run belongs to.
    parent: str | None = None
    params: dict[str, Any] = field(default_factory=dict)
    tags: dict[str, str] = field(default_factory=dict)
    #: turns, tool_calls, input_tokens, output_tokens, cost_usd, guard_denials, duration_s.
    metrics: dict[str, float] = field(default_factory=dict)
    scores: list[Score] = field(default_factory=list)
    #: The first input and the last output. Evaluators always see them; exporters only when the block captures content.
    input: str | None = None
    output: str | None = None


@dataclass(frozen=True, slots=True)
class ExportedRun:
    """The backend's handle for an exported run, kept so later scores reach it."""

    id: str
    #: Where the run can be seen, when the backend has a page for it.
    url: str | None = None


class MlopsExporter(Protocol):
    """Sends runs to one tracking backend."""

    name: str

    async def export(self, run: RunRecord) -> ExportedRun:
        """Record a finished run with its scores."""
        ...

    async def score(self, run: RunRecord, exported: ExportedRun, scores: list[Score]) -> None:
        """Add scores to a run exported before."""
        ...


@dataclass(frozen=True, slots=True)
class ExporterContext:
    """What an exporter is built from: the host's secrets (its endpoint and credentials) and an HTTP client factory."""

    secrets: Callable[[str], str | None]
    client: Callable[[], httpx.AsyncClient]


#: Builds an exporter for a bound agent. Raises BindingError when a credential it needs is missing.
ExporterFactory: TypeAlias = Callable[[ExporterContext], MlopsExporter]

#: Scores a finished run. Registered by name; an `mlops` block's `evaluators` names the ones to run.
Evaluator: TypeAlias = Callable[[RunRecord], "float | Score | list[Score] | Awaitable[float | Score | list[Score]]"]
