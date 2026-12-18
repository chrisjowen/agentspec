"""A LangChain chat model that answers from a ScriptedModel: the fake backend for tests and offline examples."""

from __future__ import annotations

from typing import Any

from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from pydantic import PrivateAttr

from crewcompose_adapter.conformance import ScriptedModel, step_parts

from . import TASK_TOOL, mcp_tool_name
from .media import MEDIA_BLOCKS, to_blocks


def _text(content: Any, blocks: list[Any]) -> str:
    if isinstance(content, str):
        return content
    if any(block.get("type") in MEDIA_BLOCKS for block in blocks):
        return "\n".join(str(block["text"]) for block in blocks if block.get("type") == "text")
    if isinstance(content, list) and all(isinstance(block, dict) and "text" in block for block in content):
        return "".join(str(block["text"]) for block in content)
    return str(content)


def _tool_name(tool: Any) -> str:
    if isinstance(tool, dict):
        return str(tool.get("name") or (tool.get("function") or {}).get("name") or "")
    return str(getattr(tool, "name", ""))


class ScriptedChatModel(BaseChatModel):
    """Answers from the script and records the system prompt, every tool result and the media types
    of the standard media blocks it is shown. A scripted step with parts is an AI message of content blocks.

    A scripted call to a tool the agent does not have, when it has deepagents' `task` tool, is a
    delegation to the sub-agent of that name.
    """

    script: Any
    #: The tool names bound to this copy (None until `bind_tools`).
    tool_names: frozenset[str] | None = None
    _seen: set[str] = PrivateAttr(default_factory=set)

    def __init__(self, script: ScriptedModel, **kwargs: Any) -> None:
        super().__init__(script=script, **kwargs)

    @property
    def _llm_type(self) -> str:
        return "crewcompose-scripted"

    def bind_tools(self, tools: Any, **kwargs: Any) -> ScriptedChatModel:
        bound = ScriptedChatModel(self.script, tool_names=frozenset(_tool_name(t) for t in tools))
        # Tool results already reported are shared, so a bound copy does not report them twice.
        bound._seen = self._seen
        return bound

    def _generate(
        self, messages: list[BaseMessage], stop: Any = None, run_manager: Any = None, **kwargs: Any
    ) -> ChatResult:
        script: ScriptedModel = self.script
        for message in messages:
            blocks = message.content_blocks if isinstance(message.content, list) else []
            text = _text(message.content, blocks)
            if message.type == "system":
                script.saw_system_prompt(text)
            seen_id = (
                getattr(message, "tool_call_id", "")
                if message.type == "tool"
                else message.id
                if message.type == "human"
                else None
            )
            if seen_id is None or seen_id in self._seen:
                continue
            self._seen.add(seen_id)
            if message.type == "tool":
                script.saw_tool_result(text)
            for block in blocks:
                if block.get("type") in MEDIA_BLOCKS:
                    script.saw_media(str(block.get("mime_type")))
        step = script.next()
        if step.tool_calls:
            names = self.tool_names
            calls = []
            for c in step.tool_calls:
                delegate = c.mcp is None and names is not None and c.name not in names and TASK_TOOL in names
                calls.append(
                    {
                        "name": mcp_tool_name(c.mcp, c.name) if c.mcp else TASK_TOOL if delegate else c.name,
                        "args": {"description": str(c.args.get("prompt", "")), "subagent_type": c.name}
                        if delegate
                        else c.args,
                        "id": script.id(),
                        "type": "tool_call",
                    }
                )
            message = AIMessage(content="", tool_calls=calls)
        elif step.parts is not None:
            message = AIMessage(content=to_blocks(step_parts(step)))  # type: ignore[arg-type]
        else:
            message = AIMessage(content=step.text or "")
        return ChatResult(generations=[ChatGeneration(message=message)])
