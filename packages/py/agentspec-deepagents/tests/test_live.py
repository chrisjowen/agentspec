"""Optional: runs against a real model through OpenRouter when OPENROUTER_API_KEY is set."""

import os

import pytest

from agentspec_adapter import ModelOption
from agentspec_adapter.conformance import live_smoke
from agentspec_deepagents import DeepAgentsAdapter

KEY = os.environ.get("OPENROUTER_API_KEY")


@pytest.mark.skipif(not KEY, reason="OPENROUTER_API_KEY is not set")
async def test_live_tool_call() -> None:
    from langchain_openai import ChatOpenAI

    model = ChatOpenAI(model="anthropic/claude-haiku-4.5", api_key=KEY, base_url="https://openrouter.ai/api/v1")
    result = await live_smoke(DeepAgentsAdapter(models={"claude-haiku": ModelOption(model, 200_000)}))
    assert "pineapple" in result.text.lower()
    assert "before_tool_call:secret_word=allow" in result.records
