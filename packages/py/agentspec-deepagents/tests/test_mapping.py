from pathlib import Path

import pytest

from agentspec_adapter import BindingError, create_agent
from agentspec_adapter.conformance import ScriptedModel
from agentspec_deepagents import DeepAgentsAdapter, default_resolve_model
from agentspec_deepagents.testing import ScriptedChatModel


def agent_file(tmp_path: Path, yaml: str) -> Path:
    path = tmp_path / "config.yaml"
    path.write_text(yaml, encoding="utf-8")
    return path


async def test_resolves_the_first_servable_family_with_reasoning(tmp_path: Path) -> None:
    script = ScriptedModel()
    script.push([{"text": "ok"}])
    calls: list[tuple[str, str | None]] = []

    async def resolve(model: str, reasoning: str | None) -> ScriptedChatModel:
        calls.append((model, reasoning))
        return ScriptedChatModel(script)

    path = agent_file(tmp_path, "spec: agent/v1\nname: a\nprompt: Hi.\nmodel: { prefer: [mistral-large, gpt-5], reasoning: high }\n")
    agent = await create_agent(path, DeepAgentsAdapter(resolve_model=resolve))
    result = await agent.run("hi")
    assert (result.status, result.text, result.model, result.ended) == ("ok", "ok", "gpt-5", False)
    assert calls == [("openai:gpt-5", "high")]


async def test_leaves_a_model_string_to_deepagents_without_reasoning() -> None:
    assert await default_resolve_model("anthropic:claude-sonnet-5", None) == "anthropic:claude-sonnet-5"


async def test_refuses_unservable_models(tmp_path: Path) -> None:
    path = agent_file(tmp_path, "spec: agent/v1\nname: a\nprompt: Hi.\nmodel: { prefer: [mistral-large] }\n")
    with pytest.raises(BindingError):
        await create_agent(path, DeepAgentsAdapter())
