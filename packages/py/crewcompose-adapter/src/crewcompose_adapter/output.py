"""Structured output (agent/v1 §5.4): the emulated `respond` tool, validation with retries, and shaping the answer."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any, Literal

from jsonschema.protocols import Validator

from crewcompose import compile_foreign_schema
from crewcompose.schemas import validate_issues

from .adapter import UNSET, BoundTool, HarnessSession, HarnessTurn
from .capabilities import Support
from .media import Part
from .policy import Policy
from .types import JsonSchema, OutputSpec
from .ui import UiEvent, library_guide, tree_components, tree_fallback, ui_problems

#: The tool the runtime generates when a harness has no native structured output (`output.*: emulated`).
RESPOND_TOOL = "respond"


@dataclass(frozen=True, slots=True)
class OutputPlan:
    """What an adapter is told about the agent's declared output (§5.4)."""

    kind: Literal["json", "ui"]
    #: The JSON Schema every answer's value must match: the agent's, or the ui library's tree schema.
    schema: JsonSchema
    #: Whether every answer must carry the value.
    require: bool
    #: True when the runtime emulates the output: it has added the `respond` tool to the plan's
    #: tools and told the model to use it. False when the adapter declared native support and
    #: returns the value itself, as `HarnessTurn.output`.
    emulated: bool


def value_schema(spec: OutputSpec) -> JsonSchema:
    """The JSON Schema an answer's value must match."""
    return spec.schema if spec.kind == "json" else spec.library.manifest["schema"]


def _validator(spec: OutputSpec) -> Validator:
    if spec.compiled is None:
        spec.compiled = compile_foreign_schema(value_schema(spec))
    return spec.compiled


def output_errors(spec: OutputSpec, value: Any) -> list[str]:
    """Why a value does not match the declared output; empty when it does. The runtime always validates, whatever the harness claims."""
    issues = validate_issues(_validator(spec), value)
    if issues:
        return [f"{issue.pointer or '/'}: {issue.message}" for issue in issues]
    return ui_problems(spec, value) if spec.kind == "ui" else []


#: How deep local `$ref`s are inlined in the emulated tool's schema before the rest is left open.
_INLINE_DEPTH = 4
_LOCAL_REF = re.compile(r"#/(\$defs|definitions)/([^/]+)")
_DROPPED = ("$defs", "definitions", "$schema", "$id")


def inline_refs(schema: JsonSchema, root: JsonSchema | None = None, depth: int = 0) -> JsonSchema:
    """A schema with its local `$ref`s (`#/$defs/...`, `#/definitions/...`) inlined, so harnesses
    whose tool schemas cannot follow references (or recursion) still show the model the shape.
    Past depth 4 a reference becomes `{}`: the runtime validates against the full schema anyway."""
    base = schema if root is None else root

    def walk(value: Any, level: int) -> Any:
        if isinstance(value, list):
            return [walk(v, level) for v in value]
        if not isinstance(value, dict):
            return value
        ref = _LOCAL_REF.fullmatch(value["$ref"]) if isinstance(value.get("$ref"), str) else None
        if ref:
            defs = base.get(ref.group(1))
            target = defs.get(ref.group(2).replace("~1", "/").replace("~0", "~")) if isinstance(defs, dict) else None
            siblings = {k: v for k, v in value.items() if k != "$ref"}
            if level >= _INLINE_DEPTH or not isinstance(target, dict):
                return walk(siblings, level)
            return {**walk(target, level + 1), **walk(siblings, level)}
        return {k: walk(v, level) for k, v in value.items() if k not in _DROPPED}

    return walk(schema, depth)


def _respond_parameters(spec: OutputSpec) -> tuple[JsonSchema, bool]:
    """The emulated tool's parameters, and whether the value is wrapped: the schema (references
    inlined) when it describes an object, else the value under `value`."""
    schema = inline_refs(value_schema(spec))
    # A ui tree is always an object node; say so for harnesses whose tools need an object schema.
    if schema.get("type") == "object" or spec.kind == "ui":
        return {**schema, "type": "object"}, False
    return {"type": "object", "properties": {"value": schema}, "required": ["value"]}, True


class OutputSlot:
    """Holds the value the `respond` tool received during one turn."""

    def __init__(self) -> None:
        self._value: Any = UNSET

    def put(self, value: Any) -> None:
        self._value = value

    def take(self) -> Any:
        """The value given since the last take, or UNSET when none was."""
        value = self._value
        self._value = UNSET
        return value


@dataclass(slots=True)
class SessionOutput:
    """A session's declared output: the spec, how it is produced, and the slot the emulated tool fills."""

    spec: OutputSpec
    plan: OutputPlan
    slot: OutputSlot = field(default_factory=OutputSlot)
    #: The emulated `respond` tool, when there is one.
    tool: BoundTool | None = None
    #: Added to the system prompt for the emulated path.
    prompt: str | None = None


def session_output(spec: OutputSpec, support: Support) -> SessionOutput:
    """How a session produces its declared output on a harness whose capability for the kind is `support`."""
    emulated = support != "native"
    plan = OutputPlan(spec.kind, value_schema(spec), spec.require, emulated)
    output = SessionOutput(spec, plan)
    if not emulated:
        return output
    parameters, wrapped = _respond_parameters(spec)

    async def invoke(args: dict[str, Any]) -> str:
        output.slot.put(args.get("value") if wrapped else args)
        return "Answer recorded."

    description = (
        "Give your answer as a UI component tree. Its arguments are the root node."
        if spec.kind == "ui"
        else "Give your answer. Its arguments are the answer, matching the declared schema."
    )
    output.tool = BoundTool(RESPOND_TOOL, description, parameters, "function", invoke)
    how = "with the answer in its `value` argument" if wrapped else "with the answer as its arguments"
    lines = [
        f"Give every answer by calling the `{RESPOND_TOOL}` tool once, {how}; it must match the tool's schema. Then reply with a short plain-text summary."
    ]
    if spec.kind == "ui":
        lines.append(f"The answer is a UI component tree. {library_guide(spec.library.manifest)}")
        lines.append("A component the library's schema accepts but that is not listed is allowed too.")
    if not spec.require:
        lines.append(f"When there is nothing to show, you may answer in plain text without calling `{RESPOND_TOOL}`.")
    output.prompt = "\n".join(lines)
    return output


def retry_message(output: SessionOutput, errors: list[str]) -> str:
    """The message that asks the model again after an answer did not validate."""
    how = f" by calling the `{RESPOND_TOOL}` tool" if output.plan.emulated else ""
    return "\n".join(
        [
            "Your answer did not match the declared output:",
            *(f"- {e}" for e in errors),
            f"Answer again{how}, fixing these problems.",
        ]
    )


@dataclass(frozen=True, slots=True)
class Produced:
    #: The harness's final text.
    text: str
    value: Any
    #: Empty when `value` is valid (or absent and not required).
    errors: list[str]
    cost_usd: float | None = None
    #: The accepted turn's message parts, when it has files (agent/v1 §5.5).
    parts: list[Part] | None = None


def harness_turn(sent: str | HarnessTurn) -> HarnessTurn:
    """What a harness's `send` returned, as a HarnessTurn."""
    return sent if isinstance(sent, HarnessTurn) else HarnessTurn(sent)


async def produce(output: SessionOutput, harness: HarnessSession, first: HarnessTurn) -> Produced:
    """Run the declared output's check over a turn: take the value (the harness's own, or what the
    emulated tool received), validate it, and ask again with the errors up to `retries` times."""
    turn = first
    cost = first.cost_usd
    attempt = 0
    while True:
        value = turn.output if turn.output is not UNSET else output.slot.take()
        if value is UNSET:
            errors = ["no answer was given in the declared output"] if output.spec.require else []
        else:
            errors = output_errors(output.spec, value)
        if not errors or attempt >= output.spec.retries:
            return Produced(turn.text, value, errors, cost, turn.parts)
        turn = harness_turn(await harness.send(retry_message(output, errors)))
        if turn.cost_usd is not None:
            cost = (cost or 0) + turn.cost_usd
        attempt += 1


@dataclass(frozen=True, slots=True)
class Answer:
    """A valid answer, ready for `before_response`: its text, its value and, for kind ui, its `ui` event (unless after_ui withheld it)."""

    text: str
    output: Any = UNSET
    ui: UiEvent | None = None
    #: Why an after_ui guard withheld the tree; the user gets the text fallback instead.
    ui_withheld: str | None = None


def _text_at(value: Any, pointer: str) -> str | None:
    current = value
    segments = [] if pointer == "" else [p.replace("~1", "/").replace("~0", "~") for p in pointer[1:].split("/")]
    for segment in segments:
        if isinstance(current, list):
            current = current[int(segment)] if segment.isdigit() and int(segment) < len(current) else None
        elif isinstance(current, dict):
            current = current.get(segment)
        else:
            return None
    return current if isinstance(current, str) else None


def json_text(value: Any) -> str:
    """A value as compact JSON, as JSON.stringify writes it."""
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


async def answer(spec: OutputSpec, produced: Produced, policy: Policy, input: str, id: str) -> Answer:
    """Shape a validated value into the answer: its text, and for a ui tree the `after_ui` guards and the `ui` event."""
    own = produced.text.strip()
    if produced.value is UNSET:
        return Answer(produced.text)
    if spec.kind == "json":
        typed = _text_at(produced.value, spec.text) if spec.text is not None else None
        return Answer(typed if typed is not None else own or json_text(produced.value), produced.value)
    library = spec.library.manifest
    fallback = None if spec.fallback == "omit" else tree_fallback(library, produced.value)
    text = own or fallback or ""
    ui = UiEvent(
        id,
        spec.library.url,
        produced.value,
        fallback,
        ("text/markdown" if spec.fallback == "markdown" else "text/plain") if fallback is not None else None,
    )
    decision = await policy.evaluate(
        "after_ui", {"input": input, "ui": ui, "response": text}, component=tree_components(library, produced.value)
    )
    if decision.verdict == "deny":
        return Answer(f"{own}\n\n{fallback}" if fallback and own else text, ui_withheld=decision.reason or "withheld")
    return Answer(text, produced.value, ui)
