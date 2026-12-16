"""A LangChain chat model that answers from a ScriptedModel: the fake backend for tests and offline examples."""

from __future__ import annotations

from typing import Any

from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from pydantic import PrivateAttr

from agentspec_adapter.conformance import ScriptedModel

from . import mcp_tool_name


class ScriptedChatModel(BaseChatModel):
    """Answers from the script and records the system prompt and every tool result it is shown."""

    script: Any
    _seen: set[str] = PrivateAttr(default_factory=set)

    def __init__(self, script: ScriptedModel, **kwargs: Any) -> None:
        super().__init__(script=script, **kwargs)

    @property
    def _llm_type(self) -> str:
        return "agentspec-scripted"

    def bind_tools(self, tools: Any, **kwargs: Any) -> ScriptedChatModel:
        return self

    def _generate(self, messages: list[BaseMessage], stop: Any = None, run_manager: Any = None, **kwargs: Any) -> ChatResult:
        script: ScriptedModel = self.script
        for message in messages:
            text = message.content if isinstance(message.content, str) else str(message.content)
            if message.type == "system":
                script.saw_system_prompt(text)
            elif message.type == "tool":
                call_id = getattr(message, "tool_call_id", "")
                if call_id not in self._seen:
                    self._seen.add(call_id)
                    script.saw_tool_result(text)
        step = script.next()
        if step.tool_calls:
            message = AIMessage(
                content="",
                tool_calls=[
                    {"name": mcp_tool_name(c.mcp, c.name) if c.mcp else c.name, "args": c.args, "id": script.id(), "type": "tool_call"}
                    for c in step.tool_calls
                ],
            )
        else:
            message = AIMessage(content=step.text or "")
        return ChatResult(generations=[ChatGeneration(message=message)])
