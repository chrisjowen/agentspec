"""Runs the repository's support-desk agent (examples/support-desk/config.yaml) on the Claude Agent SDK (the Claude Code CLI).

    uv run python examples/support_desk.py          # offline: a scripted fake model
    uv run python examples/support_desk.py --live   # the real CLI and a model through OpenRouter

--live reads OPENROUTER_API_KEY, e.g. `wh-vault run --only OPENROUTER_API_KEY -- uv run python examples/support_desk.py --live`.
"""

import asyncio
import json
import os
import sys
from pathlib import Path

from crewcompose import DirectoryRegistry
from crewcompose_adapter import GuardDecision, HandlerRegistry, ModelOption, create_agent
from crewcompose_adapter.conformance import ScriptedModel
from crewcompose_claude_agent_sdk import ClaudeAgentSdkAdapter
from crewcompose_claude_agent_sdk.testing import scripted_claude_adapter

ROOT = Path(__file__).resolve().parents[4]
LIVE = "--live" in sys.argv


def make_adapter() -> ClaudeAgentSdkAdapter:
    if LIVE:
        env = {
            "ANTHROPIC_BASE_URL": "https://openrouter.ai/api",
            "ANTHROPIC_AUTH_TOKEN": os.environ["OPENROUTER_API_KEY"],
            "ANTHROPIC_API_KEY": "",
        }
        return ClaudeAgentSdkAdapter(
            models={"claude-haiku": ModelOption("anthropic/claude-haiku-4.5", 200_000)}, sdk_options={"env": env}
        )
    # The model: a script that plays both turns offline.
    script = ScriptedModel()
    script.push(
        [
            {"tool_calls": [{"name": "lookup_order", "args": {"order_id": "A-1001"}}]},
            {"text": "Order A-1001 shipped on 2 December and arrives tomorrow."},
            {"tool_calls": [{"name": "refund_order", "args": {"order_id": "A-1001", "reason": "arrived damaged"}}]},
            {"text": "Sorry about that! I've refunded order A-1001; it takes three to five working days."},
        ]
    )
    return scripted_claude_adapter(script, on_notice=lambda _: None)


async def main() -> None:
    # The host: the handlers and tools the agent file names.
    handlers = (
        HandlerRegistry()
        .hook(
            "audit-log",
            lambda event, config: print(
                f"  [audit {config.get('level', 'info')}] {event.name} {event.tool} ({event.verdict})"
            ),
            schema={
                "type": "object",
                "properties": {"level": {"enum": ["debug", "info", "warn"]}},
                "additionalProperties": False,
            },
        )
        .guard("ask-on", lambda event, config: GuardDecision("ask", "refunds need a human"))
    )

    def approve(request) -> bool:
        print(f"  [approve] {request.event.tool} {json.dumps(request.event.data['args'])}: yes")
        return True

    agent = await create_agent(
        ROOT / "examples/support-desk/config.yaml",
        make_adapter(),
        handlers=handlers,
        registry=DirectoryRegistry(ROOT / "registry", default_registry="crewcompose"),
        tools={
            "lookup_order": lambda args, ctx: {
                "order_id": args["order_id"],
                "status": "shipped",
                "shipped_on": "2026-12-02",
                "arrives": "tomorrow",
            },
            "refund_order": lambda args, ctx: f"refunded {args['order_id']} at {ctx.params['store']}",
        },
        approve=approve,
    )
    session = await agent.start_session()
    for question in ["Where is my order A-1001?", "It arrived damaged. Can I get a refund?"]:
        print(f"> {question}")
        result = await session.turn(question)
        print(result.text if result.status == "ok" else f"[{result.status}] {result.reason}")
    await session.close()


if __name__ == "__main__":
    asyncio.run(main())
