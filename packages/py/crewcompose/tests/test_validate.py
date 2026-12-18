"""Port of test/validate.test.ts."""

from __future__ import annotations

import re
from typing import Any

import pytest

from crewcompose import validate_agent, validate_file
from helpers import REMOVE, agent, agent_with, at, codes


def test_accepts_the_minimal_agent() -> None:
    result = validate_agent(agent())
    assert result.diagnostics == []
    assert result.valid is True


INVALID: list[tuple[str, Any, str, str]] = [
    ("a non-mapping document", ["spec"], "schema", ""),
    ("a wrong spec version", agent(spec="agent/v2"), "schema", "/spec"),
    ("a missing name", agent(name=REMOVE), "schema", ""),
    ("an upper-case name", agent(name="Reviewer"), "schema", "/name"),
    ("a non-semver version", agent(version="1.2"), "schema", "/version"),
    ("neither prompt nor prompt_ref", agent(prompt=REMOVE), "prompt", ""),
    ("both prompt and prompt_ref", agent(prompt_ref="prompts://acme/p@1"), "prompt", ""),
    ("an empty prompt", agent(prompt=""), "schema", "/prompt"),
    (
        "a provider in model",
        agent(model={"prefer": ["claude-opus"], "provider": "anthropic"}),
        "schema",
        "/model/provider",
    ),
    ("an api key in model", agent(model={"api_key": "x"}), "schema", "/model/api_key"),
    ("an unknown reasoning level", agent(model={"reasoning": "max"}), "schema", "/model/reasoning"),
    ("a malformed min_context", agent(model={"min_context": "200 tokens"}), "schema", "/model/min_context"),
    ("a param that is not a schema", agent(params={"repo": {"type": "strung"}}), "schema", "/params/repo/type"),
    ("a function tool without a description", agent(tools={"t": {"type": "function"}}), "schema", "/tools/t"),
    (
        "a tool with an unknown type",
        agent(tools={"t": {"type": "python", "callable": "a.b"}}),
        "schema",
        "/tools/t/type",
    ),
    ("an agent tool without ref", agent(tools={"t": {"type": "agent"}}), "schema", "/tools/t"),
    (
        "a use tool with other keys",
        agent(tools={"t": {"use": "toolsets://a/b", "type": "function"}}),
        "schema",
        "/tools/t/type",
    ),
    (
        "an mcp server with url and command",
        agent(mcp={"s": {"url": "https://x.example", "command": "x"}}),
        "schema",
        "/mcp/s/command",
    ),
    ("an mcp server with nothing", agent(mcp={"s": {"tools": ["a"]}}), "schema", "/mcp/s"),
    ("an mcp url that is not http", agent(mcp={"s": {"url": "ftp://x.example"}}), "schema", "/mcp/s/url"),
    (
        "a hook entry with use",
        agent(hooks={"before_turn": [{"use": "guardsets://a/b"}]}),
        "schema",
        "/hooks/before_turn/0",
    ),
    ("a guard entry without handler", agent(guards={"before_turn": [{"with": {}}]}), "schema", "/guards/before_turn/0"),
    (
        "an unknown match key",
        agent(guards={"before_turn": [{"handler": "h", "match": {"file": "*"}}]}),
        "schema",
        "/guards/before_turn/0/match/file",
    ),
    ("an unknown top-level key", agent(promt="typo"), "unknown-key", "/promt"),
    ("an x- block", agent_with({"x-persona": {"name": "A"}}), "unknown-key", "/x-persona"),
]


@pytest.mark.parametrize(("doc", "code", "ptr"), [case[1:] for case in INVALID], ids=[case[0] for case in INVALID])
def test_rejects(doc: Any, code: str, ptr: str) -> None:
    result = validate_agent(doc)
    assert result.valid is False
    assert any(d.code == code and d.pointer == ptr for d in result.diagnostics), (
        f'expected {code} at "{ptr}", got {result.diagnostics}'
    )


def test_suggests_the_core_key_for_a_typo() -> None:
    result = validate_agent(agent(skils=[]))
    assert re.search(r'did you mean "skills"', result.diagnostics[0].message)


def test_rejects_an_unknown_event_suggesting_the_closest() -> None:
    result = validate_agent(agent(hooks={"after_tool_cal": [{"handler": "audit-log"}]}))
    assert at(result, "unknown-event") == ["/hooks/after_tool_cal"]
    assert re.search(r'did you mean "after_tool_call"', result.diagnostics[0].message)


class TestValidateFile:
    def test_reports_yaml_errors_with_positions(self, temp_dir) -> None:
        d = temp_dir({"config.yaml": "spec: agent/v1\nname: a\nname: b\nprompt: hi\n"})
        result = validate_file(d / "config.yaml")
        assert codes(result) == ["yaml"]
        assert result.diagnostics[0].line == 3

    def test_attaches_the_line_of_the_offending_node(self, temp_dir) -> None:
        d = temp_dir({"config.yaml": "spec: agent/v1\nname: a\nprompt: hi\nmodel:\n  reasoning: max\n"})
        result = validate_file(d / "config.yaml")
        assert [(x.code, x.pointer, x.line) for x in result.diagnostics] == [("schema", "/model/reasoning", 5)]

    def test_resolves_file_references_from_the_config_directory(self, temp_dir) -> None:
        d = temp_dir({"config.yaml": "spec: agent/v1\nname: a\nprompt_ref: file:./p.md\n", "p.md": "hi"})
        assert validate_file(f"{d}/config.yaml").diagnostics == []
