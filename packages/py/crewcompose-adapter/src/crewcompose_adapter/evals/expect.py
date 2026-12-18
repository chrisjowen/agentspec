"""Check expectations against an attempt's result and transcript (EVALS_SPEC.md §6)."""

from __future__ import annotations

import asyncio
import inspect
import json
import re
from dataclasses import dataclass
from typing import Any

from crewcompose._jsregex import js_regex

from ..conditions import MISSING, holds, json_equal
from ..handlers import HandlerRegistry, JudgeRequest, JudgeResult
from .types import AttemptOutcome, EvalCase, Expectation

_SUBJECT_FIELDS = ("tool", "mcp", "from", "to", "command", "workflow", "stage", "gate")

#: A `judge` expectation's default timeout (EVALS_SPEC.md §6.4), when the host sets none.
DEFAULT_JUDGE_TIMEOUT_MS = 60_000


def js(value: Any) -> str:
    """A value as JavaScript's JSON.stringify writes it, for messages."""
    if value is MISSING:
        return "undefined"
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str)


def js_number(value: float) -> str:
    """A number as JavaScript writes it (`1`, not `1.0`)."""
    return str(int(value)) if float(value).is_integer() else repr(float(value))


def _call_matches(call: dict[str, Any], want: dict[str, Any]) -> bool:
    """A call matches `{ name, mcp?, args? }` when the names agree and every given argument equals the call's."""
    if call["name"] != want.get("name"):
        return False
    if want.get("mcp") is not None and call.get("mcp") != want["mcp"]:
        return False
    if isinstance(want.get("args"), dict):
        return all(json_equal(call["args"].get(key, MISSING), value) for key, value in want["args"].items())
    return True


@dataclass(slots=True)
class ExpectContext:
    case: EvalCase
    outcome: AttemptOutcome
    handlers: HandlerRegistry
    #: How long a `judge` expectation waits for its handler before failing it (EVALS_SPEC.md §6.4; default 60000ms).
    judge_timeout_ms: float | None = None


def _compare_text(text: str, spec: dict[str, Any]) -> str | None:
    def fold(s: str) -> str:
        return s.lower() if spec.get("ignore_case") is True else s

    t = fold(text)
    show = js(f"{text[:200]}…" if len(text) > 200 else text)
    if isinstance(spec.get("equals"), str):
        return None if t == fold(spec["equals"]) else f"text is {show}, not {js(spec['equals'])}"
    if isinstance(spec.get("contains"), str):
        return None if fold(spec["contains"]) in t else f"text {show} does not contain {js(spec['contains'])}"
    if isinstance(spec.get("not_contains"), str):
        return f"text {show} contains {js(spec['not_contains'])}" if fold(spec["not_contains"]) in t else None
    if isinstance(spec.get("contains_any"), list):
        found = any(fold(str(s)) in t for s in spec["contains_any"])
        return None if found else f"text {show} contains none of {js(spec['contains_any'])}"
    if isinstance(spec.get("contains_all"), list):
        missing = [s for s in spec["contains_all"] if fold(str(s)) not in t]
        return None if not missing else f"text {show} lacks {js(missing)}"
    if isinstance(spec.get("matches"), str):
        try:
            matched = js_regex(spec["matches"], spec.get("ignore_case") is True).search(text) is not None
        except re.error as error:
            return f"/{spec['matches']}/ is not a regular expression this runtime can run: {error}"
        return None if matched else f"text {show} does not match /{spec['matches']}/"
    return "no comparison given"


async def check(expectation: Expectation, index: int, context: ExpectContext) -> dict[str, Any]:
    """Check one expectation against an attempt (EVALS_SPEC.md §6). A judge that fails or raises fails the expectation."""
    kind = next(iter(expectation))
    value = expectation[kind]
    outcome = context.outcome
    result = outcome.result

    def done(failure: str | None, **extra: Any) -> dict[str, Any]:
        report: dict[str, Any] = {"index": index, "kind": kind, "passed": failure is None}
        if failure is not None:
            report["message"] = failure
        return {**report, **extra}

    def condition(target: Any, what: str) -> dict[str, Any]:
        if target is MISSING:
            return done(f"there is no {what}")
        return done(None if holds(value, target) else f"{what} {js(target)} does not satisfy {js(value)}")

    calls = outcome.tool_calls
    if kind == "tool_called":
        matching = [
            c
            for c in calls
            if _call_matches(c, value) and (value.get("verdict") is None or c["verdict"] == value["verdict"])
        ]
        seen = ", ".join(c["name"] for c in calls) or "none"
        name = str(value.get("name"))
        if isinstance(value.get("count"), int) and not isinstance(value["count"], bool):
            count = value["count"]
            ok = len(matching) == count
            return done(None if ok else f'{len(matching)} matching calls of "{name}", expected {count} (calls: {seen})')
        return done(None if matching else f'no matching call of "{name}" (calls: {seen})')
    if kind == "tool_order":
        wants = [{"name": w} if isinstance(w, str) else w for w in value]
        at = 0
        for call in calls:
            if at < len(wants) and _call_matches(call, wants[at]):
                at += 1
        names = [c["name"] for c in calls]
        return done(
            None
            if at == len(wants)
            else f"calls {js(names)} do not include {js([w.get('name') for w in wants])} in order"
        )
    if kind == "guard":
        return done(_guard(value, outcome.transcript))
    if kind == "text":
        text = result.get("text")
        return done(_compare_text(text, value) if isinstance(text, str) else "there is no response text")
    if kind in ("output", "result", "votes", "bindings"):
        target = result if kind == "result" else result.get(kind, MISSING)
        return condition(target, {"votes": "vote", "bindings": "binding"}.get(kind, kind))
    if kind == "outcome":
        wrong = [k for k in ("status", "decision") if value.get(k) is not None and result.get(k, MISSING) != value[k]]
        return done("; ".join(f"{k} is {js(result.get(k, MISSING))}, not {js(value[k])}" for k in wrong) or None)
    if kind == "message_denied":
        denied = result.get("denied_messages") or []
        held = any(all(value.get(k) is None or m.get(k) == value[k] for k in ("from", "to")) for m in denied)
        return done(None if held else f"no message {js(value)} was denied")
    if kind == "stages":
        stages = result.get("stages", MISSING)
        return done(None if json_equal(stages, value) else f"stages ran were {js(stages)}")
    if kind == "limits":
        over = exceeded_limits(context.case, outcome)
        if outcome.limit_stopped:
            return done(f"a limit stopped the run{f': {outcome.error}' if outcome.error else ''}")
        return done(f"over the case's caps: {', '.join(over)}" if over else None)
    if kind == "not":
        inner = await check(value, 0, context)
        return done(f"the expectation held: {js(value)}" if inner["passed"] else None, children=[inner])
    if kind in ("all", "any"):
        children = [await check(child, i, context) for i, child in enumerate(value)]
        held = all(c["passed"] for c in children) if kind == "all" else any(c["passed"] for c in children)
        failure = "not every expectation held" if kind == "all" else "no expectation held"
        return done(None if held else failure, children=children)
    if kind == "judge":
        return await _judge(value, context, done)
    return done(f'unknown expectation "{kind}"')


def _guard(want: dict[str, Any], transcript: list[dict[str, Any]]) -> str | None:
    events = [
        e
        for e in transcript
        if e["type"] == "event"
        and e.get("event") == want.get("event")
        and all(want.get(f) is None or e.get(f) == want[f] for f in _SUBJECT_FIELDS)
    ]

    def holds_for(e: dict[str, Any]) -> bool:
        if want.get("handler") is not None:
            return any(
                g["handler"] == want["handler"] and g["verdict"] == want.get("verdict") for g in e.get("guards") or []
            )
        return e.get("asked") is True if want.get("verdict") == "ask" else e.get("verdict") == want.get("verdict")

    if any(holds_for(e) for e in events):
        return None
    if not events:
        return f"no {want.get('event')} event matched"
    saw = ", ".join(f"{e.get('verdict')}{' (asked)' if e.get('asked') else ''}" for e in events)
    return f"{want.get('event')} verdicts were {saw}, not {want.get('verdict')}"


async def _judge(spec: dict[str, Any], context: ExpectContext, done: Any) -> dict[str, Any]:
    name = str(spec.get("handler"))
    handler = context.handlers.get_judge(name)
    if handler is None:
        return done(f'judge "{name}" is not registered')
    c = context.case
    case = {"id": c.id, "suite": c.suite, **({"description": c.description} if c.description is not None else {})}
    request = JudgeRequest(case, c.input, context.outcome.result, context.outcome.transcript)
    timeout_ms = context.judge_timeout_ms if context.judge_timeout_ms is not None else DEFAULT_JUDGE_TIMEOUT_MS
    try:
        verdict = handler(request, spec["with"] if isinstance(spec.get("with"), dict) else {})
        if inspect.isawaitable(verdict):
            verdict = await asyncio.wait_for(verdict, timeout_ms / 1000)
    except TimeoutError:
        return done(f'judge "{name}" timed out after {js_number(timeout_ms)}ms')
    except Exception as error:
        return done(f'judge "{name}" failed: {error}')
    if isinstance(verdict, JudgeResult):
        verdict = {"pass": verdict.passed, "score": verdict.score, "label": verdict.label, "reason": verdict.reason}
    if not isinstance(verdict, dict) or not isinstance(verdict.get("pass"), bool):
        return done(f'judge "{name}" returned no pass verdict')
    extra: dict[str, Any] = {}
    score = verdict.get("score")
    if isinstance(score, (int, float)) and not isinstance(score, bool):
        extra["score"] = score
    for key in ("label", "reason"):
        if isinstance(verdict.get(key), str):
            extra[key] = verdict[key]
    reason = verdict.get("reason")
    failure = None if verdict["pass"] else f'judge "{name}" failed the attempt{f": {reason}" if reason else ""}'
    return done(failure, **extra)


def exceeded_limits(c: EvalCase, outcome: AttemptOutcome) -> list[str]:
    """The case's caps (EVALS_SPEC.md §5) the attempt went over."""
    limits = c.limits or {}
    over: list[str] = []
    tokens = outcome.usage["input_tokens"] + outcome.usage["output_tokens"]
    used = {
        "max_turns": outcome.turns,
        "max_tool_calls": len(outcome.tool_calls),
        "max_cost_usd": outcome.usage["cost_usd"],
        "max_tokens": tokens,
    }
    for key, amount in used.items():
        if limits.get(key) is not None and amount > limits[key]:
            over.append(f"{key} ({js_number(amount)} > {js_number(limits[key])})")
    return over
