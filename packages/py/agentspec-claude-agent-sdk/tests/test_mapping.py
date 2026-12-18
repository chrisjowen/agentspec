import json
from pathlib import Path
from typing import Any

import pytest
from claude_agent_sdk import ClaudeAgentOptions

from agentspec_adapter import (
    BindingError,
    FilePart,
    GuardDecision,
    HandlerRegistry,
    MediaError,
    PolicyEvent,
    TextPart,
    ToolContext,
    create_agent,
)
from agentspec_adapter.conformance import CONFORMANCE_DIR, ScriptedModel
from agentspec_claude_agent_sdk import ClaudeAgentSdkAdapter
from agentspec_claude_agent_sdk.testing import CRASH_TOOL, FakeClaudeCode, scripted_claude_adapter


def agent_file(tmp_path: Path, yaml: str) -> Path:
    skill = tmp_path / "skills/house-style/SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.write_text("---\nname: house-style\ndescription: Style.\n---\nShort sentences.\n", encoding="utf-8")
    path = tmp_path / "config.yaml"
    path.write_text(yaml, encoding="utf-8")
    return path


async def test_maps_model_reasoning_isolation_and_skills(tmp_path: Path) -> None:
    script = ScriptedModel()
    script.push([{"text": "ok"}])
    seen: list[ClaudeAgentOptions] = []

    def transport(options: ClaudeAgentOptions) -> FakeClaudeCode:
        seen.append(options)
        return FakeClaudeCode(script, options)

    yaml = 'spec: agent/v1\nname: a\nprompt: Be brief.\nmodel: { prefer: [gpt-5, claude-opus], reasoning: high }\nskills: ["file:./skills/house-style"]\n'
    agent = await create_agent(agent_file(tmp_path, yaml), ClaudeAgentSdkAdapter(transport=transport))
    result = await agent.run("hi")
    assert (result.status, result.text) == ("ok", "ok")
    options = seen[0]
    assert options.model == "opus"
    assert options.effort == "high"
    assert options.system_prompt == "Be brief."
    assert options.tools == []
    assert options.setting_sources == []
    assert len(options.plugins) == 1
    assert "house-style" in script.skills


async def test_refuses_non_claude_models(tmp_path: Path) -> None:
    with pytest.raises(BindingError):
        await create_agent(agent_file(tmp_path, "spec: agent/v1\nname: a\nprompt: Hi.\nmodel: { prefer: [gpt-5] }\n"), ClaudeAgentSdkAdapter())


async def test_threads_a_genuine_tool_crash_into_after_tool_call_as_is_error(tmp_path: Path) -> None:
    script = ScriptedModel()
    script.push([{"tool_calls": [{"name": CRASH_TOOL, "args": {"message": "boom"}}]}, {"text": "done"}])
    seen_errors: list[Any] = []

    def record_error(event: Any, _config: dict[str, Any]) -> None:
        seen_errors.append(event.data["is_error"])

    def deny_on(_event: Any, config: dict[str, Any]) -> GuardDecision:
        return GuardDecision(verdict="deny", reason=str(config["reason"]))

    handlers = HandlerRegistry().hook("record-error", record_error).guard("deny-on", deny_on)
    adapter = scripted_claude_adapter(script)
    yaml = (
        "spec: agent/v1\nname: a\nprompt: Use tools.\n"
        "guards:\n  after_tool_call: [{ handler: deny-on, with: { reason: crashed tools are denied } }]\n"
        "hooks:\n  after_tool_call: [{ handler: record-error }]\n"
    )
    agent = await create_agent(agent_file(tmp_path, yaml), adapter, handlers=handlers)
    result = await agent.run("go")
    assert result.status == "ok"
    assert seen_errors == [True]
    assert any("crashed tools are denied" in text for text in script.seen)


async def test_sends_pdf_and_text_files_as_document_blocks_the_model_is_shown(tmp_path: Path) -> None:
    script = ScriptedModel()
    script.push([{"text": "read"}])
    yaml = "spec: agent/v1\nname: a\nprompt: Read.\nio: { input: { file: { types: [application/pdf, text/*] } } }\n"
    agent = await create_agent(agent_file(tmp_path, yaml), scripted_claude_adapter(script))
    result = await agent.run([TextPart("read these"), FilePart("application/pdf", data=b"%PDF", name="policy.pdf"), FilePart("text/markdown", data=b"# Notes")])
    assert result.status == "ok"
    assert script.media == ["application/pdf", "text/plain"]


async def test_refuses_an_image_type_claude_does_not_take_before_sending_the_turn(tmp_path: Path) -> None:
    script = ScriptedModel()
    agent = await create_agent(agent_file(tmp_path, "spec: agent/v1\nname: a\nprompt: Look.\nio: { input: { image: true } }\n"), scripted_claude_adapter(script))
    with pytest.raises(MediaError):
        await agent.run([FilePart("image/bmp", data=b"BM")])
    assert script.calls == 0


async def test_fails_a_tool_call_whose_result_has_a_file_other_than_an_image_so_the_model_is_told(tmp_path: Path) -> None:
    script = ScriptedModel()
    script.push([{"tool_calls": [{"name": "report", "args": {}}]}, {"text": "no report"}])
    yaml = "spec: agent/v1\nname: a\nprompt: Report.\nio: { input: { file: true } }\ntools:\n  report: { type: function, description: Make a report. }\n"

    def report(_args: dict[str, Any], _ctx: ToolContext) -> list[FilePart]:
        return [FilePart("application/pdf", data=b"%P")]

    agent = await create_agent(agent_file(tmp_path, yaml), scripted_claude_adapter(script), tools={"report": report})
    assert (await agent.run("report")).status == "ok"
    assert any("carries only" in text for text in script.seen), script.seen
    assert script.media == []


async def test_refuses_an_mcp_image_the_agent_io_input_does_not_accept_and_tells_the_model(tmp_path: Path) -> None:
    script = ScriptedModel()
    script.push([{"tool_calls": [{"name": "snapshot", "mcp": "fixture", "args": {}}]}, {"text": "no image"}])
    results: list[Any] = []

    def record(event: PolicyEvent, _config: dict[str, Any]) -> None:
        results.append(event.data["is_error"])

    server = json.dumps(str(CONFORMANCE_DIR / "fixtures" / "mcp-server.mjs"))
    yaml = f"spec: agent/v1\nname: a\nprompt: Snap.\nmcp:\n  fixture: {{ command: node, args: [{server}] }}\nhooks: {{ after_tool_call: [{{ handler: record }}] }}\n"
    agent = await create_agent(agent_file(tmp_path, yaml), scripted_claude_adapter(script), handlers=HandlerRegistry().hook("record", record))
    assert (await agent.run("snap")).status == "ok"
    assert any("io.input" in text for text in script.seen), script.seen
    assert script.media == []
    assert results == [True]
