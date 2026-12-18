"""Port of test/output.test.ts: output (agent/v1 §5.2)."""

from __future__ import annotations

import json
from typing import Any

from crewcompose import DirectoryRegistry, MemoryRegistry, create_lock, validate_agent
from helpers import ROOT, agent, at, codes

registry = DirectoryRegistry(ROOT / "registry", default_registry="crewcompose")
verdict = {
    "type": "object",
    "required": ["verdict"],
    "properties": {"verdict": {"enum": ["pass", "fail"]}, "summary": {"type": "string"}},
}


def ui(**extra: Any) -> dict[str, Any]:
    return agent(
        **{
            "extensions": ["ui@1"],
            "ui": {"library": "ui-lib://crewcompose/openui@1"},
            "output": {"kind": "ui"},
            **extra,
        }
    )


def test_accepts_an_inline_schema_a_text_pointer_and_retries() -> None:
    result = validate_agent(agent(output={"schema": verdict, "text": "/summary", "on_invalid": {"retries": 2}}))
    assert result.diagnostics == []


def test_needs_exactly_one_of_schema_and_schema_ref_for_kind_json() -> None:
    assert at(validate_agent(agent(output={"kind": "json"})), "output-schema") == ["/output"]
    both = validate_agent(agent(output={"schema": verdict, "schema_ref": "file:./s.json"}))
    assert "output-schema" in codes(both)


def test_rejects_a_schema_that_does_not_compile() -> None:
    result = validate_agent(agent(output={"schema": {"$ref": "#/$defs/missing"}}))
    assert at(result, "output-schema") == ["/output/schema"]


def test_rejects_unknown_keys_a_bad_pointer_and_a_bad_kind() -> None:
    result = validate_agent(agent(output={"schema": verdict, "text": "summary", "kind": "xml", "strict": True}))
    assert sorted(at(result, "schema")) == ["/output/kind", "/output/strict", "/output/text"]


def test_reads_schema_ref_from_a_file_and_compiles_it(temp_dir) -> None:
    d = temp_dir({"schemas/ok.json": json.dumps(verdict), "schemas/bad.yaml": "type: 42\n"})
    assert validate_agent(agent(output={"schema_ref": "file:./schemas/ok.json"}), base_dir=d).diagnostics == []
    bad = validate_agent(agent(output={"schema_ref": "file:./schemas/bad.yaml"}), base_dir=d)
    assert at(bad, "output-schema") == ["/output/schema_ref"]
    missing = validate_agent(agent(output={"schema_ref": "file:./schemas/none.json"}), base_dir=d)
    assert codes(missing) == ["file-not-found"]


def test_accepts_schemas_and_rejects_other_kinds_for_schema_ref() -> None:
    ok = validate_agent(agent(output={"schema_ref": "schemas://crewcompose/review-verdict@1"}), registry=registry)
    assert ok.diagnostics == []
    wrong = validate_agent(agent(output={"schema_ref": "skills://crewcompose/review-verdict@1"}), registry=registry)
    assert "reference-kind" in codes(wrong)


def test_needs_ui_1_for_kind_ui_and_takes_no_schema_of_its_own() -> None:
    result = validate_agent(agent(output={"kind": "ui", "schema": verdict}), registry=registry)
    assert sorted(at(result, "output-kind")) == ["/output/kind", "/output/schema"]


def test_accepts_a_ui_answer_from_a_library_the_ui_block_names() -> None:
    block = {"library": "ui-lib://crewcompose/openui@1", "components": ["card", "acme.*"], "fallback": "text"}
    result = validate_agent(ui(ui=block), registry=registry)
    assert result.diagnostics == []
    assert [e.id for e in result.extensions] == ["ui"]


def test_checks_ui_library_like_a_core_reference(temp_dir) -> None:
    wrong = validate_agent(ui(ui={"library": "ext://crewcompose/openui@1"}), registry=registry)
    assert at(wrong, "reference-kind") == ["/ui/library"]
    escape = validate_agent(ui(ui={"library": "file:../lib"}), registry=registry, base_dir=temp_dir())
    assert at(escape, "file-escape") == ["/ui/library"]


def test_rejects_a_library_that_is_not_a_valid_ui_library_manifest() -> None:
    reg = MemoryRegistry(
        {
            "ext://crewcompose/ui": {
                "1.0.0": {
                    "extension.yaml": (ROOT / "registry/ext/crewcompose/ui/1.0.0/extension.yaml").read_text(
                        encoding="utf-8"
                    )
                }
            },
            "ui-lib://crewcompose/broken": {
                "1.0.0": {"library.yaml": "spec: ui-library/v1\nid: broken\nversion: 1.0.0\n"}
            },
            "ui-lib://crewcompose/badschema": {
                "1.0.0": {
                    "library.yaml": 'spec: ui-library/v1\nid: badschema\nversion: 1.0.0\nschema: { $ref: "#/nope" }\n'
                }
            },
        },
        default_registry="crewcompose",
    )
    for name in ("broken", "badschema"):
        result = validate_agent(ui(ui={"library": f"ui-lib://crewcompose/{name}@1"}), registry=reg)
        assert at(result, "output-schema") == ["/ui/library"], name


def test_accepts_match_component_on_after_ui_guards() -> None:
    guards = {"after_ui": [{"handler": "deny-forms", "match": {"component": ["form", "acme.*"]}}]}
    result = validate_agent(ui(guards=guards), registry=registry)
    assert result.diagnostics == []


def test_locks_the_output_schema_and_the_ui_library(temp_dir) -> None:
    d = temp_dir({"s.json": json.dumps(verdict)})
    json_lock = create_lock(agent(output={"schema_ref": "file:./s.json"}), base_dir=d)
    assert list(json_lock.lock.references) == ["file:./s.json"]
    result = create_lock(ui(), base_dir=d, registry=registry)
    assert result.diagnostics == []
    assert sorted(result.lock.references) == ["ui-lib://crewcompose/openui@1", "ui@1"]
    assert result.lock.references["ui-lib://crewcompose/openui@1"].url == "ui-lib://crewcompose/openui@1.0.0"
