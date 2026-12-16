from pathlib import Path
from typing import Any

import pytest
from claude_agent_sdk import ClaudeAgentOptions

from agentspec_adapter import BindingError, GuardDecision, HandlerRegistry, create_agent
from agentspec_adapter.conformance import ScriptedModel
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
