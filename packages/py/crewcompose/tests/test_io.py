"""Port of test/io.test.ts."""

from __future__ import annotations

from typing import Any

import pytest

from crewcompose import validate_agent
from helpers import agent


def test_accepts_the_issue_sketch() -> None:
    result = validate_agent(
        agent(
            io={
                "input": {
                    "text": True,
                    "image": {"types": ["image/png", "image/jpeg"], "max_bytes": "10mb", "max_parts": 5},
                    "audio": {"types": ["audio/*"]},
                },
                "output": {"text": True, "audio": {"types": ["audio/mpeg"]}},
            },
            params={
                "policy_document": {
                    "type": "string",
                    "contentMediaType": "application/pdf",
                    "contentEncoding": "base64",
                }
            },
            guards={"before_turn": [{"handler": "h", "match": {"media": ["image/*", "audio/*"]}}]},
        )
    )
    assert result.diagnostics == []


def test_accepts_boolean_modalities_and_integer_limits() -> None:
    result = validate_agent(
        agent(io={"input": {"image": True, "file": {"max_bytes": 1000}}, "output": {"video": False}})
    )
    assert result.diagnostics == []


INVALID: list[tuple[str, Any, str, str]] = [
    ("an unknown modality", agent(io={"input": {"document": True}}), "schema", "/io/input/document"),
    ("an unknown direction", agent(io={"both": {"text": True}}), "schema", "/io/both"),
    ("an unknown modality key", agent(io={"input": {"image": {"formats": ["png"]}}}), "schema", "/io/input/image"),
    ("a malformed media type", agent(io={"input": {"image": {"types": ["png"]}}}), "schema", "/io/input/image"),
    ("an upper-case media type", agent(io={"input": {"image": {"types": ["image/PNG"]}}}), "schema", "/io/input/image"),
    ("empty types", agent(io={"input": {"image": {"types": []}}}), "schema", "/io/input/image"),
    (
        "a malformed max_bytes",
        agent(io={"input": {"image": {"max_bytes": "10 megabytes"}}}),
        "schema",
        "/io/input/image",
    ),
    ("a zero max_parts", agent(io={"input": {"image": {"max_parts": 0}}}), "schema", "/io/input/image"),
    ("a non-boolean text", agent(io={"output": {"text": "yes"}}), "schema", "/io/output/text"),
    (
        "an audio type under image",
        agent(io={"input": {"image": {"types": ["audio/mpeg"]}}}),
        "io",
        "/io/input/image/types/0",
    ),
    (
        "an image type under file",
        agent(io={"output": {"file": {"types": ["application/pdf", "image/png"]}}}),
        "io",
        "/io/output/file/types/1",
    ),
    (
        "a file param with a bad media type",
        agent(params={"doc": {"type": "string", "contentMediaType": "pdf"}}),
        "io",
        "/params/doc/contentMediaType",
    ),
    (
        "a file param with a non-base64 encoding",
        agent(params={"doc": {"type": "string", "contentMediaType": "application/pdf", "contentEncoding": "base32"}}),
        "io",
        "/params/doc/contentEncoding",
    ),
    (
        "a template that inlines a file param",
        agent(
            prompt="Read {{params.doc}}.",
            params={"doc": {"type": "string", "contentMediaType": "application/pdf", "contentEncoding": "base64"}},
        ),
        "io",
        "/prompt",
    ),
    (
        "a with: that inlines a file param",
        agent(
            params={"doc": {"type": "string", "contentMediaType": "application/pdf"}},
            hooks={"before_turn": [{"handler": "h", "with": {"file": "{{params.doc?}}"}}]},
        ),
        "io",
        "/hooks/before_turn/0/with/file",
    ),
]


def test_accepts_templates_and_conditions_that_read_a_file_params_description() -> None:
    result = validate_agent(
        agent(
            prompt="The policy is {{params.doc.size}} bytes of {{params.doc.media_type}}.",
            params={"doc": {"type": "string", "contentMediaType": "application/pdf", "contentEncoding": "base64"}},
            tools={
                "t": {
                    "type": "function",
                    "description": "Read it.",
                    "when": {"path": "params.doc.media_type", "equals": "application/pdf"},
                }
            },
        )
    )
    assert result.diagnostics == []


@pytest.mark.parametrize(("name", "doc", "code", "ptr"), INVALID, ids=[c[0] for c in INVALID])
def test_rejects(name: str, doc: Any, code: str, ptr: str) -> None:
    result = validate_agent(doc)
    assert result.valid is False
    assert any(d.code == code and d.pointer == ptr for d in result.diagnostics), (
        f"expected {code} at {ptr!r}, got {[d.to_json() for d in result.diagnostics]}"
    )
