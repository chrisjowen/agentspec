"""Port of test/output.test.ts: declared output (agent/v1 §5.2), the emulated respond tool, ui trees and typed verdicts."""

import json
import re
from pathlib import Path
from typing import Any

import pytest

from crewcompose_adapter import (
    Capability,
    GuardDecision,
    HandlerRegistry,
    HarnessTurn,
    PatternOutcome,
    SessionPlan,
    UnsupportedFeatureError,
    assert_supported,
    create_agent,
    inline_refs,
    tree_components,
    tree_fallback,
    typed_choice,
)
from crewcompose_adapter.conformance import ScriptedModel
from crewcompose_pattern_loop import Until, meets
from crewcompose_pattern_review import verdict_of
from reference_adapter import CAPABILITIES, CREW, ReferenceAdapter

VERDICT = "output:\n  schema: { type: object, required: [verdict], properties: { verdict: { enum: [pass, fail] }, note: { type: string } } }\n"


class _NativeSession:
    def __init__(self, values: list[Any], inputs: list[str]) -> None:
        self._values = values
        self._inputs = inputs

    async def send(self, text: str) -> HarnessTurn:
        self._inputs.append(text)
        return HarnessTurn("answered", output=self._values.pop(0)) if self._values else HarnessTurn("answered")

    async def close(self) -> None:
        pass


class NativeHarness:
    """A harness with native structured output: each turn answers the next scripted value as `output`."""

    id = "native"
    crew = CREW

    def __init__(
        self, values: list[Any], plans: list[SessionPlan], inputs: list[str], unsupported: str | None = None
    ) -> None:
        native = Capability("native", "native")
        self.capabilities = {**CAPABILITIES, "output.json": native, "output.ui": native}
        if unsupported is not None:
            self.capabilities[unsupported] = Capability("unsupported", "no structured output")
        self._values, self._plans, self._inputs = values, plans, inputs

    def prepare(self, agent: Any) -> None:
        assert_supported(self.id, agent, self.capabilities)

    async def create_session(self, plan: SessionPlan) -> _NativeSession:
        self._plans.append(plan)
        return _NativeSession(self._values, self._inputs)


def _config(tmp_path: Path, extra: str = "") -> Path:
    path = tmp_path / "config.yaml"
    path.write_text(f"spec: agent/v1\nname: a\nprompt: Review.\n{VERDICT}{extra}", encoding="utf-8")
    return path


async def test_takes_a_native_harness_value_without_a_respond_tool_and_asks_again_with_the_errors(
    tmp_path: Path,
) -> None:
    plans: list[SessionPlan] = []
    inputs: list[str] = []
    agent = await create_agent(
        _config(tmp_path), NativeHarness([{"verdict": "maybe"}, {"verdict": "pass"}], plans, inputs)
    )
    result = await agent.run("review")
    assert result.status == "ok"
    assert result.output == {"verdict": "pass"}
    assert plans[0].output is not None and plans[0].output.emulated is False
    assert not any(t.name == "respond" for t in plans[0].tools)
    assert re.search(r"did not match the declared output[\s\S]*/verdict", inputs[1])


class _RetryFilesSession:
    def __init__(self, turns: list[HarnessTurn]) -> None:
        self._turns = turns

    async def send(self, text: str) -> HarnessTurn:
        return self._turns.pop(0)

    async def close(self) -> None:
        pass


class RetryFilesHarness:
    """A native harness whose scripted turns each carry different file parts."""

    id = "native"
    crew = CREW

    def __init__(self, turns: list[HarnessTurn]) -> None:
        native = Capability("native", "native")
        self.capabilities = {**CAPABILITIES, "output.json": native, "output.ui": native}
        self._turns = turns

    def prepare(self, agent: Any) -> None:
        pass

    async def create_session(self, plan: SessionPlan) -> _RetryFilesSession:
        return _RetryFilesSession(self._turns)


async def test_carries_the_accepted_retrys_files_not_the_rejected_attempts_and_checks_them_against_io_output(
    tmp_path: Path,
) -> None:
    from crewcompose_adapter.media import FilePart, TextPart

    file_a = FilePart("image/png", data=b"\x01")
    file_b = FilePart("image/png", data=b"\x02")
    turns = [
        HarnessTurn("first", output={"verdict": "maybe"}, parts=[TextPart("first"), file_a]),
        HarnessTurn("second", output={"verdict": "pass"}, parts=[TextPart("second"), file_b]),
    ]
    config = _config(tmp_path, "io: { output: { image: true } }\n")
    agent = await create_agent(config, RetryFilesHarness(turns))
    result = await agent.run("review")
    assert result.status == "ok"
    assert result.output == {"verdict": "pass"}
    assert [p for p in (result.parts or []) if isinstance(p, FilePart)] == [file_b]


async def test_drops_the_rejected_attempts_files_when_the_accepted_retry_carries_none(tmp_path: Path) -> None:
    from crewcompose_adapter.media import FilePart

    turns = [
        HarnessTurn("first", output={"verdict": "maybe"}, parts=[FilePart("image/png", data=b"\x01")]),
        HarnessTurn("second", output={"verdict": "pass"}),
    ]
    config = _config(tmp_path, "io: { output: { image: true } }\n")
    agent = await create_agent(config, RetryFilesHarness(turns))
    result = await agent.run("review")
    assert result.status == "ok"
    assert result.output == {"verdict": "pass"}
    assert [p for p in (result.parts or []) if isinstance(p, FilePart)] == []


async def test_refuses_an_agent_whose_output_kind_the_harness_cannot_carry(tmp_path: Path) -> None:
    with pytest.raises(UnsupportedFeatureError, match=r"output\.json at /output: no structured output"):
        await create_agent(_config(tmp_path), NativeHarness([], [], [], unsupported="output.json"))


async def test_shows_the_before_response_guards_the_typed_value(tmp_path: Path) -> None:
    def no_fail(event: Any, _config: dict[str, Any]) -> GuardDecision:
        return GuardDecision("deny" if (event.data.get("output") or {}).get("verdict") == "fail" else "allow")

    handlers = HandlerRegistry().guard("no-fail", no_fail)
    config = _config(tmp_path, "guards:\n  before_response: [{ handler: no-fail }]\n")
    agent = await create_agent(config, NativeHarness([{"verdict": "fail"}], [], []), handlers=handlers)
    assert (await agent.run("review")).status == "withheld"


async def test_an_invalid_answer_fails_closed_after_its_retries(tmp_path: Path) -> None:
    agent = await create_agent(_config(tmp_path), NativeHarness([{"verdict": "maybe"}, {"verdict": "nope"}], [], []))
    result = await agent.run("review")
    assert (result.status, result.event, result.code) == ("invalid", "output", "output-invalid")
    assert result.reason is not None and result.reason.startswith(
        "the answer did not match the declared output after 2 attempts: "
    )


async def test_a_legitimate_null_answer_from_the_respond_tool_validates_instead_of_counting_as_no_answer(
    tmp_path: Path,
) -> None:
    seen: list[dict[str, Any]] = []

    def capture(event: Any, _config: dict[str, Any]) -> GuardDecision:
        seen.append(dict(event.data))
        return GuardDecision("allow")

    handlers = HandlerRegistry().guard("capture", capture)
    config = tmp_path / "config.yaml"
    config.write_text(
        "spec: agent/v1\nname: a\nprompt: Review.\noutput:\n  schema: { type: [object, 'null'] }\nguards:\n  before_response: [{ handler: capture }]\n",
        encoding="utf-8",
    )
    model = ScriptedModel()
    model.push([{"tool_calls": [{"name": "respond", "args": {"value": None}}]}, {"text": "Done."}])
    agent = await create_agent(config, ReferenceAdapter(model), handlers=handlers)
    result = await agent.run("hi")
    assert result.status == "ok"
    assert result.output is None
    assert "output" in seen[0] and seen[0]["output"] is None


async def test_a_sub_agent_that_answers_null_gives_the_literal_json_null_as_its_tool_result(tmp_path: Path) -> None:
    (tmp_path / "reviewer.yaml").write_text(
        "spec: agent/v1\nname: reviewer\nprompt: Review.\noutput:\n  schema: { type: [object, 'null'] }\n",
        encoding="utf-8",
    )
    (tmp_path / "config.yaml").write_text(
        'spec: agent/v1\nname: a\nprompt: Delegate.\ntools:\n  review: { type: agent, description: Reviews., ref: "file:./reviewer.yaml" }\n',
        encoding="utf-8",
    )
    model = ScriptedModel()
    model.push(
        [
            {"tool_calls": [{"name": "review", "args": {"prompt": "review it"}}]},
            {"tool_calls": [{"name": "respond", "args": {"value": None}}]},
            {"text": "Reviewed."},
            {"text": "Done."},
        ]
    )
    agent = await create_agent(tmp_path / "config.yaml", ReferenceAdapter(model))
    result = await agent.run("go")
    assert result.status == "ok"
    assert "null" in model.seen


def test_inlines_local_references_leaving_deep_recursion_open() -> None:
    node = {"type": "object", "properties": {"kids": {"type": "array", "items": {"$ref": "#/$defs/node"}}}}
    inlined = inline_refs({"$ref": "#/$defs/node", "$defs": {"node": node}})
    assert inlined["type"] == "object"
    assert inlined["properties"]["kids"]["items"]["properties"]["kids"]["items"]["type"] == "object"
    assert "$ref" not in json.dumps(inlined)
    assert "$defs" not in inlined


LIBRARY = {
    "spec": "ui-library/v1",
    "id": "l",
    "version": "1.0.0",
    "schema": {},
    "tree": {"component": "type", "children": ["items", "slots/*"]},
    "components": {"card": {"fallback": "{{title}}"}, "note": {"fallback": "{{missing}}"}},
}
TREE = {
    "type": "card",
    "title": "A",
    "items": [{"type": "x.custom", "slots": {"a": {"type": "card", "title": "B"}, "b": [{"type": "note"}]}}],
}


def test_walks_by_the_library_rules_custom_components_included() -> None:
    assert tree_components(LIBRARY, TREE) == ["card", "x.custom", "card", "note"]


def test_reads_fallbacks_from_the_catalogue_skipping_templates_that_read_missing_fields() -> None:
    assert tree_fallback(LIBRARY, TREE) == "A\nB"


def test_typed_choice_reads_verdict_then_decision() -> None:
    assert typed_choice({"verdict": "pass"}) == "pass"
    assert typed_choice({"decision": "approve"}, ["approve"]) == "approve"
    assert typed_choice({"verdict": "maybe"}, ["pass", "fail"]) is None
    assert typed_choice("pass") is None


def test_review_and_loop_read_typed_verdicts_first() -> None:
    assert (
        verdict_of(PatternOutcome("ok", answer="fail, then pass", output={"verdict": "Pass"}), ["pass", "fail"])
        == "pass"
    )
    assert verdict_of(PatternOutcome("ok", answer="fail"), ["pass", "fail"]) == "fail"
    assert (
        meets(PatternOutcome("ok", answer="approved, mostly", output={"verdict": "revise"}), Until(says="approved"))
        is False
    )
    assert meets(PatternOutcome("ok", answer="Approved."), Until(says="approved")) is True
