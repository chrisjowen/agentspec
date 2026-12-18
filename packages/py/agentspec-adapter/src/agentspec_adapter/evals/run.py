"""Run a subject's eval suites and build the eval-report/v1 document (EVALS_SPEC.md §5, §7)."""

from __future__ import annotations

import os
import time
from collections.abc import Callable
from dataclasses import replace
from datetime import UTC, datetime
from typing import Any

from ..adapter import HarnessAdapter
from ..conformance.scripted import ScriptedModel
from ..crew.load import load_crew
from ..crew.types import ResolvedCrew
from ..handlers import HandlerRegistry
from ..load import load_agent
from ..types import ResolvedAgent
from .expect import ExpectContext, check, exceeded_limits
from .run_agent import run_agent_attempt
from .run_crew import run_crew_attempt
from .suite import EvalInputError, EvalPlan, load_eval_plan
from .types import AdapterOrFactory, AttemptOutcome, EvalCase, EvalHost


def is_factory(adapter: AdapterOrFactory) -> bool:
    """Whether the host's adapter is a factory taking a scripted model, rather than an adapter."""
    return isinstance(adapter, type) or not hasattr(adapter, "create_session")


def harness_for(host: EvalHost, script: list[dict[str, Any]]) -> HarnessAdapter:
    """The harness for one attempt: a fixed adapter, or one built around a fresh scripted model loaded with the case's script."""
    if not is_factory(host.adapter):
        return host.adapter  # type: ignore[return-value]
    model = ScriptedModel()
    model.push(script)
    return host.adapter(model)  # type: ignore[operator,call-arg]


def _load_subject(plan: EvalPlan, host: EvalHost, handlers: HandlerRegistry) -> ResolvedAgent | ResolvedCrew:
    try:
        if plan.subject["spec"] == "crew/v1":
            return load_crew(plan.path, registry=host.registry, handlers=handlers.catalog())
        return load_agent(plan.path, registry=host.registry, handlers=handlers.catalog())
    except Exception as error:
        raise EvalInputError(f"{plan.subject['path']} cannot be loaded: {error}") from error


async def _attempt(
    subject: ResolvedAgent | ResolvedCrew,
    c: EvalCase,
    host: EvalHost,
    handlers: HandlerRegistry,
    adapter: HarnessAdapter,
) -> AttemptOutcome:
    if isinstance(subject, ResolvedCrew):
        return await run_crew_attempt(subject, c, host, handlers, adapter)
    return await run_agent_attempt(subject, c, host, handlers, adapter)


def _ms(since: float) -> int:
    return round((time.monotonic() - since) * 1000)


async def run_evals(
    path: str | os.PathLike[str],
    host: EvalHost,
    *,
    cases: list[str] | None = None,
    repeat: int | None = None,
    model: list[str] | None = None,
    on_case: Callable[[dict[str, Any]], None] | None = None,
    judge_timeout_ms: float | None = None,
) -> dict[str, Any]:
    """Run a subject's eval suites (EVALS_SPEC.md): every case `repeat` times on the host's harness,
    tools doubled, guards real, each expectation checked, every attempt reported.

    * `cases`: run only these cases, by id. `repeat`: attempts per case, over every case's own.
    * `model`: model preferences for every case, over the cases' own.
    * `on_case`: called with each case's report, for progress output.
    * `judge_timeout_ms`: how long a `judge` expectation waits for its handler, over the host's.

    Returns the eval-report/v1 document. Raises EvalInputError when the subject or a suite is
    invalid, before anything runs.
    """
    started_at = datetime.now(UTC)
    started = time.monotonic()
    handlers = host.handlers or HandlerRegistry()
    plan = load_eval_plan(path, registry=host.registry, handlers=handlers.catalog())
    unknown = [i for i in cases or [] if not any(c.id == i for c in plan.cases)]
    if unknown:
        names = ", ".join(f'"{i}"' for i in unknown)
        raise EvalInputError(f"no case {names} in {path}'s eval suites")
    subject = _load_subject(plan, host, handlers)

    adapter_id: str | None = None
    reports: list[dict[str, Any]] = []
    for planned in plan.cases:
        if cases is not None and planned.id not in cases:
            continue
        c = planned if model is None else replace(planned, model={**(planned.model or {}), "prefer": model})
        attempts: list[dict[str, Any]] = []
        for n in range(1, (repeat if repeat is not None else c.repeat) + 1):
            adapter = harness_for(host, c.script)
            adapter_id = adapter_id or adapter.id
            begun = time.monotonic()
            outcome = await _attempt(subject, c, host, handlers, adapter)
            timeout_ms = judge_timeout_ms if judge_timeout_ms is not None else host.judge_timeout_ms
            expectations = [
                await check(e, i, ExpectContext(c, outcome, handlers, timeout_ms)) for i, e in enumerate(c.expect)
            ]
            exceeded = exceeded_limits(c, outcome)
            attempt: dict[str, Any] = {
                "attempt": n,
                "passed": all(e["passed"] for e in expectations) and not exceeded and not outcome.limit_stopped,
            }
            if outcome.error is not None:
                attempt["error"] = outcome.error
            attempt.update(duration_ms=_ms(begun), model=outcome.model, usage=outcome.usage)
            if c.limits is not None:
                attempt["limits"] = {"within": not exceeded and not outcome.limit_stopped, "exceeded": exceeded}
            attempt.update(expectations=expectations, result=outcome.result, transcript=outcome.transcript)
            attempts.append(attempt)
        observed = sum(1 for a in attempts if a["passed"]) / len(attempts)
        report: dict[str, Any] = {"suite": c.suite, "id": c.id}
        if c.description is not None:
            report["description"] = c.description
        report.update(passed=observed >= c.pass_rate, pass_rate=c.pass_rate, observed_rate=observed, attempts=attempts)
        reports.append(report)
        if on_case is not None:
            on_case(report)

    every = [a for r in reports for a in r["attempts"]]
    fallback = "scripted" if is_factory(host.adapter) else host.adapter.id  # type: ignore[union-attr]
    return {
        "spec": "eval-report/v1",
        "subject": plan.subject,
        "adapter": adapter_id or fallback,
        "started_at": started_at.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "duration_ms": _ms(started),
        "summary": {
            "cases": len(reports),
            "passed": sum(1 for r in reports if r["passed"]),
            "failed": sum(1 for r in reports if not r["passed"]),
            "attempts": len(every),
            "cost_usd": sum(a["usage"]["cost_usd"] for a in every),
            "input_tokens": sum(a["usage"]["input_tokens"] for a in every),
            "output_tokens": sum(a["usage"]["output_tokens"] for a in every),
        },
        "cases": reports,
    }
