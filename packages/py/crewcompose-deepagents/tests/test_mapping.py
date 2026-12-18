import json
from pathlib import Path
from typing import Any

import pytest

from crewcompose_adapter import BindingError, FilePart, HandlerRegistry, PolicyEvent, TextPart, create_agent
from crewcompose_adapter.conformance import CONFORMANCE_DIR, ScriptedModel
from crewcompose_deepagents import DeepAgentsAdapter, default_resolve_model
from crewcompose_deepagents.testing import ScriptedChatModel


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

    path = agent_file(
        tmp_path, "spec: agent/v1\nname: a\nprompt: Hi.\nmodel: { prefer: [mistral-large, gpt-5], reasoning: high }\n"
    )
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


async def test_sends_files_as_standard_blocks_and_returns_output_blocks_as_parts(tmp_path: Path) -> None:
    script = ScriptedModel()
    script.push(
        [
            {
                "parts": [
                    {"type": "text", "text": "a chart"},
                    {"type": "file", "media_type": "image/png", "data": "iVBORw==", "name": "chart.png"},
                ]
            }
        ]
    )
    path = agent_file(
        tmp_path,
        "spec: agent/v1\nname: a\nprompt: Chart.\nio: { input: { file: { types: [application/pdf] } }, output: { image: true } }\n",
    )
    agent = await create_agent(path, DeepAgentsAdapter(model=ScriptedChatModel(script), on_notice=lambda _: None))
    result = await agent.run([TextPart("chart this"), FilePart("application/pdf", data=b"%PDF", name="data.pdf")])
    assert (result.status, result.text) == ("ok", "a chart")
    assert result.parts == [
        TextPart("a chart"),
        FilePart("image/png", data=bytes([0x89, 0x50, 0x4E, 0x47]), name="chart.png"),
    ]
    assert script.media == ["application/pdf"]


async def test_refuses_an_mcp_image_the_agent_io_input_does_not_accept_and_tells_the_model(tmp_path: Path) -> None:
    script = ScriptedModel()
    script.push([{"tool_calls": [{"name": "snapshot", "mcp": "fixture", "args": {}}]}, {"text": "no image"}])
    results: list[Any] = []

    def record(event: PolicyEvent, _config: dict[str, Any]) -> None:
        results.append(event.data["is_error"])

    server = json.dumps(str(CONFORMANCE_DIR / "fixtures" / "mcp-server.mjs"))
    yaml = f"spec: agent/v1\nname: a\nprompt: Snap.\nmcp:\n  fixture: {{ command: node, args: [{server}] }}\nhooks: {{ after_tool_call: [{{ handler: record }}] }}\n"
    adapter = DeepAgentsAdapter(model=ScriptedChatModel(script), on_notice=lambda _: None)
    agent = await create_agent(agent_file(tmp_path, yaml), adapter, handlers=HandlerRegistry().hook("record", record))
    assert (await agent.run("snap")).status == "ok"
    assert any("io.input" in text for text in script.seen), script.seen
    assert script.media == []
    assert results == [True]
