"""Optional: runs the real Claude Code CLI against OpenRouter's Anthropic-compatible API when OPENROUTER_API_KEY is set."""

import os

import pytest

from crewcompose_adapter import ModelOption
from crewcompose_adapter.conformance import live_smoke
from crewcompose_claude_agent_sdk import ClaudeAgentSdkAdapter

KEY = os.environ.get("OPENROUTER_API_KEY")


@pytest.mark.skipif(not KEY, reason="OPENROUTER_API_KEY is not set")
async def test_live_tool_call() -> None:
    adapter = ClaudeAgentSdkAdapter(
        models={"claude-haiku": ModelOption("anthropic/claude-haiku-4.5", 200_000)},
        max_turns=6,
        sdk_options={
            "env": {
                "ANTHROPIC_BASE_URL": "https://openrouter.ai/api",
                "ANTHROPIC_AUTH_TOKEN": KEY or "",
                "ANTHROPIC_API_KEY": "",
            }
        },
    )
    result = await live_smoke(adapter)
    assert "pineapple" in result.text.lower()
    assert "before_tool_call:secret_word=allow" in result.records
