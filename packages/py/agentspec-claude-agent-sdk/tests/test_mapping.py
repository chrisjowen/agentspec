from pathlib import Path

import pytest
from claude_agent_sdk import ClaudeAgentOptions

from agentspec_adapter import BindingError, create_agent
from agentspec_adapter.conformance import ScriptedModel
from agentspec_claude_agent_sdk import ClaudeAgentSdkAdapter
from agentspec_claude_agent_sdk.testing import FakeClaudeCode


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
