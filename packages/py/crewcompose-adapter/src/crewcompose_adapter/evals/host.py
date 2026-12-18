"""The default eval host: the reference adapter on a scripted model, with the sample handlers."""

from __future__ import annotations

import json
from typing import Any

from ..conformance.reference import ReferenceAdapter
from ..handlers import GuardDecision, HandlerRegistry, JudgeRequest, JudgeResult, PolicyEvent
from .types import EvalHost

_KEYWORD_SCHEMA = {
    "type": "object",
    "properties": {
        "all": {"type": "array", "items": {"type": "string"}},
        "any": {"type": "array", "items": {"type": "string"}},
        "none": {"type": "array", "items": {"type": "string"}},
    },
    "additionalProperties": False,
}

_AUDIT_LOG_SCHEMA = {
    "type": "object",
    "properties": {"level": {"enum": ["debug", "info", "warn"]}},
    "additionalProperties": False,
}


def keyword_judge(request: JudgeRequest, config: dict[str, Any]) -> JudgeResult:
    """The sample judge every runner registers (`keyword-judge`).

    Passes when the final text contains every word of `all`, at least one of `any` and none of
    `none` (case-insensitive). Its score is the share of checks that held. A stand-in for an LLM
    judge, so example evals run offline.
    """
    text = request.result.get("text")
    text = text.lower() if isinstance(text, str) else ""

    def words(key: str) -> list[str]:
        value = config.get(key)
        return [str(w).lower() for w in value] if isinstance(value, list) else []

    checks = [(w in text, f'missing "{w}"') for w in words("all")]
    if words("any"):
        checks.append(
            (any(w in text for w in words("any")), f"none of {json.dumps(words('any'), separators=(',', ':'))}")
        )
    checks.extend((w not in text, f'contains "{w}"') for w in words("none"))
    failed = [why for ok, why in checks if not ok]
    score = 1 if not checks else (len(checks) - len(failed)) / len(checks)
    return JudgeResult(not failed, score=score, reason="; ".join(failed) if failed else None)


def _deny_on(_event: PolicyEvent, config: dict[str, Any]) -> GuardDecision:
    reason = config.get("reason")
    return GuardDecision("deny", reason if isinstance(reason, str) else "denied by deny-on")


def _nothing(_event: PolicyEvent, _config: dict[str, Any]) -> None:
    return None


def sample_handlers() -> HandlerRegistry:
    """The sample handlers of the repository's example runtime (examples/handlers.yaml) and of the
    conformance suite, with behaviour an offline eval can rely on: `ask-on` asks, `deny-on` denies
    (with `with.reason`), `allow` and `redact-pii` allow, recording hooks do nothing, and
    `keyword-judge` judges."""
    return (
        HandlerRegistry()
        .hook("record", _nothing)
        .hook("audit-log", _nothing, schema=_AUDIT_LOG_SCHEMA)
        .hook("status-log", _nothing)
        .guard("allow", lambda *_: "allow")
        .guard("redact-pii", lambda *_: "allow")
        .guard("ask-on", lambda *_: GuardDecision("ask", "needs a human"))
        .guard("deny-on", _deny_on)
        .judge(
            "keyword-judge",
            keyword_judge,
            description="Passes when the final text has the given words.",
            schema=_KEYWORD_SCHEMA,
        )
    )


def reference_host() -> EvalHost:
    """The default eval host: the reference adapter on a scripted model (cases answer from `script`)
    with the sample handlers."""
    return EvalHost(adapter=ReferenceAdapter, handlers=sample_handlers())
