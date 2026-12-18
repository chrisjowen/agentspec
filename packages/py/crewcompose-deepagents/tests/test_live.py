"""Optional: runs against a real model through OpenRouter when OPENROUTER_API_KEY is set."""

import json
import os
from pathlib import Path

import pytest

from crewcompose import DirectoryRegistry
from crewcompose_adapter import ModelOption, create_crew
from crewcompose_adapter.conformance import REGISTRY_DIR, live_smoke
from crewcompose_deepagents import DeepAgentsAdapter

KEY = os.environ.get("OPENROUTER_API_KEY")


def openrouter_adapter() -> DeepAgentsAdapter:
    from langchain_openai import ChatOpenAI

    model = ChatOpenAI(model="anthropic/claude-haiku-4.5", api_key=KEY, base_url="https://openrouter.ai/api/v1")
    return DeepAgentsAdapter(models={"claude-haiku": ModelOption(model, 200_000)}, on_notice=lambda _: None)


@pytest.mark.skipif(not KEY, reason="OPENROUTER_API_KEY is not set")
async def test_live_tool_call() -> None:
    result = await live_smoke(openrouter_adapter())
    assert "pineapple" in result.text.lower()
    assert "before_tool_call:secret_word=allow" in result.records


@pytest.mark.skipif(not KEY, reason="OPENROUTER_API_KEY is not set")
async def test_live_committee(tmp_path: Path) -> None:
    """A two-member committee: one round of positions, then a vote between two options."""
    for name in ("optimist", "skeptic"):
        prompt = f"You are the {name} on a two-person review committee. Answer in one or two short sentences."
        agent = {"spec": "agent/v1", "name": name, "prompt": prompt, "model": {"prefer": ["claude-haiku"]}}
        (tmp_path / f"{name}.yaml").write_text(json.dumps(agent), encoding="utf-8")
    crew = {
        "spec": "crew/v1",
        "name": "live-committee",
        "pattern": "committee@1",
        "members": {"optimist": {"agent": "file:./optimist.yaml"}, "skeptic": {"agent": "file:./skeptic.yaml"}},
        "committee": {"rounds": 1, "vote": {"method": "plurality", "options": ["ship", "wait"]}},
        "outcome": {"by": "vote"},
    }
    (tmp_path / "crew.yaml").write_text(json.dumps(crew), encoding="utf-8")
    registry = DirectoryRegistry(REGISTRY_DIR, default_registry="crewcompose")
    bound = await create_crew(tmp_path / "crew.yaml", openrouter_adapter(), registry=registry)
    result = await bound.run("Should we ship a login page that passed review but has no load test yet?")
    assert result.votes is not None and set(result.votes) == {"optimist", "skeptic"}
    assert all(vote in ("ship", "wait") for vote in result.votes.values())
    assert len(result.transcript) == 8
