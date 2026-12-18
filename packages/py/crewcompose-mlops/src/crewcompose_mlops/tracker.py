"""Turn one agent's sessions into run records."""

from __future__ import annotations

import copy
import hashlib
import inspect
import json
import re
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from crewcompose import serialize_lock
from crewcompose_adapter import InstrumentedTarget, PolicyObserver, PolicyTrace, TokenUsage

from .types import Evaluator, RunRecord, RunVersions, Score


@dataclass(frozen=True, slots=True)
class MlopsSettings:
    """An `mlops` block, with its defaults."""

    exporter: str
    experiment: str
    run_name: str | None = None
    tags: dict[str, str] = field(default_factory=dict)
    params: bool = True
    capture_content: bool = False
    evaluators: list[str] = field(default_factory=list)


def mlops_settings(target: InstrumentedTarget) -> MlopsSettings | None:
    """The settings an `mlops` block gives, or None when the target has none."""
    block = target.blocks.get("mlops")
    if not isinstance(block, dict):
        return None
    return MlopsSettings(
        exporter=str(block.get("exporter")),
        experiment=block["experiment"] if isinstance(block.get("experiment"), str) else target.name,
        run_name=block.get("run_name") if isinstance(block.get("run_name"), str) else None,
        tags={str(k): str(v).lower() if isinstance(v, bool) else str(v) for k, v in (block.get("tags") or {}).items()},
        params=block.get("params") is not False,
        capture_content=block.get("capture_content") is True,
        evaluators=[str(e) for e in block.get("evaluators") or []],
    )


def _sha256(text: str) -> str:
    return "sha256-" + hashlib.sha256(text.encode()).hexdigest()


def versions_of(target: InstrumentedTarget) -> RunVersions:
    """Which prompt and model versions the target's runs come from: content hashes of its prompt and lock."""
    agent = target.agent
    ref = agent.prompt_ref if agent is not None else None
    entry = target.lock.references.get(ref) if target.lock is not None and ref is not None else None
    return RunVersions(
        prompt_sha256=_sha256(agent.prompt if agent is not None else ""),
        agent=target.version,
        prompt_ref=ref,
        prompt_integrity=entry.integrity if entry is not None else None,
        lock=_sha256(serialize_lock(target.lock)) if target.lock is not None else None,
        model_prefer=list(agent.model.prefer) if agent is not None and agent.model is not None else None,
        model_reasoning=agent.model.reasoning if agent is not None and agent.model is not None else None,
    )


async def evaluate(
    run: RunRecord, evaluators: list[tuple[str, Evaluator]], on_error: Callable[[BaseException], None]
) -> list[Score]:
    """Score a run with each evaluator; one that raises is reported and skipped."""
    scores: list[Score] = []
    for name, evaluator in evaluators:
        try:
            result: Any = evaluator(run)
            if inspect.isawaitable(result):
                result = await result
            if isinstance(result, int | float):
                scores.append(Score(name, float(result)))
            else:
                scores.extend(result if isinstance(result, list) else [result])
        except Exception as error:
            on_error(RuntimeError(f'evaluator "{name}" failed on run {run.id}: {error}'))
    return scores


def _text(value: Any) -> str:
    return value if isinstance(value, str) else json.dumps(value, default=str)


def tracker(
    target: InstrumentedTarget, settings: MlopsSettings, finish: Callable[[RunRecord], Awaitable[None]]
) -> PolicyObserver:
    """The observer that counts turns, tool calls, tokens, cost and denials, and hands each finished run to `finish`.

    It returns `finish`'s awaitable for the event that ends a run, so the policy waits for the export.
    A record always holds the first input and last output, for evaluators; the instrumentation drops
    them before export unless the block captures content.
    """
    versions = versions_of(target)
    open_runs: dict[str, RunRecord] = {}

    def observe(trace: PolicyTrace) -> Awaitable[None] | None:
        e, decision = trace.event, trace.decision
        sid, data = e.session.id, e.data
        if e.name in ("on_session_start", "on_crew_start"):
            now = time.time()
            run = RunRecord(
                id=sid,
                name=settings.run_name or f"{target.name}-{re.sub(r'[^A-Za-z0-9]', '', sid)[:8]}",
                agent=target.name,
                experiment=settings.experiment,
                started_at=now,
                ended_at=now,
                versions=copy.deepcopy(versions),
                parent=e.session.parent.id if e.session.parent is not None else None,
                params=copy.deepcopy(e.session.params) if settings.params else {},
                tags=dict(settings.tags),
                metrics={
                    "turns": 0,
                    "tool_calls": 0,
                    "input_tokens": 0,
                    "output_tokens": 0,
                    "cost_usd": 0.0,
                    "guard_denials": 0,
                    "duration_s": 0.0,
                },
            )
            if decision.verdict == "deny":
                run.status = "denied"
                run.metrics["guard_denials"] = 1
                return finish(run)
            open_runs[sid] = run
            return None
        run = open_runs.get(sid)
        if run is None:
            return None
        if decision.verdict == "deny":
            run.metrics["guard_denials"] += 1
        if e.name == "before_turn":
            if decision.verdict == "allow":
                run.metrics["turns"] += 1
            if run.input is None and data.get("input") is not None:
                run.input = _text(data["input"])
        elif e.name == "before_tool_call" and decision.verdict == "allow":
            run.metrics["tool_calls"] += 1
        elif e.name == "after_turn":
            usage = data.get("usage")
            if isinstance(usage, TokenUsage):
                run.metrics["input_tokens"] += usage.input_tokens or 0
                run.metrics["output_tokens"] += usage.output_tokens or 0
                if usage.model and usage.model not in run.versions.models_used:
                    run.versions.models_used.append(usage.model)
            if isinstance(data.get("cost_usd"), int | float):
                run.metrics["cost_usd"] += data["cost_usd"]
            if data.get("response") is not None:
                run.output = _text(data["response"])
        elif e.name in ("on_session_end", "on_crew_end"):
            run.ended_at = time.time()
            run.metrics["duration_s"] = run.ended_at - run.started_at
            run.status = (
                "failed"
                if data.get("status") == "failed"
                else "denied"
                if data.get("reason") == "denied"
                else "finished"
            )
            if isinstance(data.get("text"), str):
                run.output = data["text"]
            del open_runs[sid]
            return finish(run)
        return None

    return observe
