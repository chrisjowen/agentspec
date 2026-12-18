"""A one-turn check against a real model, used by adapters' optional live tests."""

from __future__ import annotations

import json
import tempfile
from dataclasses import dataclass
from pathlib import Path

from ..adapter import HarnessAdapter
from ..handlers import HandlerRegistry
from ..runtime import create_agent
from .agents import _record_of


@dataclass(frozen=True, slots=True)
class LiveSmokeResult:
    text: str
    records: list[str]


async def live_smoke(adapter: HarnessAdapter, prefer: list[str] | None = None) -> LiveSmokeResult:
    """A one-turn check against a real model: the agent must call its `secret_word` tool
    (gated by a recording hook) and answer with the word. Adapters run it from their optional
    live tests, which skip when no API key is available."""
    directory = Path(tempfile.mkdtemp(prefix="crewcompose-live-"))
    config = directory / "config.yaml"
    config.write_text(
        json.dumps(
            {
                "spec": "agent/v1",
                "name": "live-smoke",
                "prompt": "You are a test agent. Always call the secret_word tool first, then reply with exactly the word it returned and nothing else.",
                "model": {"prefer": prefer or ["claude-haiku"]},
                "tools": {
                    "secret_word": {
                        "type": "function",
                        "description": "Returns the secret word.",
                        "parameters": {"type": "object", "properties": {}},
                    }
                },
                "hooks": {"before_tool_call": [{"handler": "record"}]},
            }
        ),
        encoding="utf-8",
    )
    records: list[str] = []
    handlers = HandlerRegistry().hook("record", lambda event, _config: records.append(_record_of(event)))
    agent = await create_agent(
        config, adapter, handlers=handlers, tools={"secret_word": lambda _args, _ctx: "pineapple"}
    )
    result = await agent.run("What is the secret word?")
    if result.status != "ok":
        raise RuntimeError(f"live smoke turn was {result.status}: {result.reason}")
    return LiveSmokeResult(result.text or "", records)
