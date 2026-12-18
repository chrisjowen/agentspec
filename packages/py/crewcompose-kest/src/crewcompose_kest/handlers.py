"""The `kest` guard and hook, bound to an crewcompose_adapter HandlerRegistry."""

from __future__ import annotations

from typing import Any

from crewcompose_adapter import GuardDecision, HandlerRegistry, PolicyEvent
from crewcompose_adapter.extensions import ExtensionEffect

from .runtime import Kest, KestEvent

#: The handler name agent and crew files use.
HANDLER = "kest"

#: JSON Schema of a kest entry's `with:`, for the handlers/v1 catalogue. Guards read `policy`, `engine`
#: and `on_deny`; hooks read `classification`, `add_taints`, `remove_taints`, `origin` (and `policy`, which
#: they record as the entry's function policy).
WITH_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "policy": {
            "type": "string",
            "pattern": "^file:",
            "description": "The Rego or Cedar policy, as a file: reference.",
        },
        "engine": {"enum": ["rego", "cedar"], "description": "Defaults to the policy file's extension."},
        "on_deny": {"enum": ["deny", "ask"], "description": "What a denial becomes (guards). Default deny."},
        "on_allow": {
            "enum": ["ask", "approve"],
            "description": "What an allow becomes (gates). Default ask: the next decider decides.",
        },
        "classification": {
            "enum": ["system", "data", "critic", "snapshot", "sanitizer"],
            "description": "The recorded entry's Kest classification (hooks).",
        },
        "add_taints": {"type": "array", "items": {"type": "string", "minLength": 1}},
        "remove_taints": {"type": "array", "items": {"type": "string", "minLength": 1}},
        "origin": {
            "type": "string",
            "minLength": 1,
            "description": "Where the result came from, as a Kest origin (hooks).",
        },
    },
    "additionalProperties": False,
}

DESCRIPTION = (
    "Kest (optional; Kest itself is installed separately). As a guard, checks the event against a Rego or Cedar "
    "policy; as a hook, signs the event into the session's Kest lineage; as a crew/v2 gate decider, checks the gate."
)


def register_kest(registry: HandlerRegistry, kest: Kest) -> HandlerRegistry:
    """Register the `kest` guard and hook on `registry`. A guard that fails (no policy, Kest missing,
    a policy that does not load) denies, as agent/v1 §7.4 requires."""

    def guard(event: PolicyEvent, config: dict[str, Any]) -> GuardDecision:
        subject = KestEvent.of(event)
        outcome = kest.check(subject, config)
        if outcome.verdict == "allow" and kest.settings.otel and event.name == "before_message":
            _attach_baggage(kest.baggage(subject.lineage_key))
        return GuardDecision(outcome.verdict, outcome.reason)

    def hook(event: PolicyEvent, config: dict[str, Any]) -> None:
        kest.record(KestEvent.of(event), config)

    registry.guard(HANDLER, guard, description=DESCRIPTION, schema=WITH_SCHEMA)
    registry.hook(HANDLER, hook)
    return registry


def kest_applier(block: Any, params: dict[str, Any]) -> ExtensionEffect:
    """The extension applier for the `kest` block: it changes nothing in the prompt (the handlers read the
    settings), so hosts register it with `extensions={"kest": kest_applier}`."""
    return ExtensionEffect()


def _attach_baggage(entries: dict[str, str]) -> None:
    """Put the lineage into the current OpenTelemetry context's baggage, for an instrumented HTTP client
    to carry to a remote member. The coordinator delivers the message from this same context."""
    from opentelemetry import baggage, context

    current = context.get_current()
    for key, value in entries.items():
        current = baggage.set_baggage(key, value, context=current)
    context.attach(current)
