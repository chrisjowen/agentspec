# agentspec-deepagents

Runs `agent/v1` agents on [LangChain Deep Agents](https://github.com/langchain-ai/deepagents)
for Python (`deepagents`). See [`agentspec-adapter`](../agentspec-adapter) for how loading,
binding, guards and sessions work; this package only maps a session onto `create_deep_agent`.

```python
from agentspec_adapter import create_agent
from agentspec_deepagents import DeepAgentsAdapter

agent = await create_agent("config.yaml", DeepAgentsAdapter(), tools={"lookup_order": lookup_order})
result = await agent.run("Where is order A-1001?")
```

Install the provider you use: `agentspec-deepagents[anthropic]` or `agentspec-deepagents[openai]`.

## Options

| Option | Meaning |
| --- | --- |
| `models` | Model families the host serves, merged over `DEFAULT_MODELS` (`claude-opus`, `claude-sonnet`, `claude-haiku`, `gpt-5`). A value is a `ModelOption` of a `provider:model` string or a chat model, with its context window. |
| `model` | Force one model (for example a fake). Recorded as a substitution and reported through `on_notice`. |
| `resolve_model` | Turns a chosen string and `model.reasoning` into what `create_deep_agent` receives. The default maps reasoning to Anthropic `effort` or OpenAI `reasoning_effort`. |
| `on_notice` | Operator-visible notices; defaults to a warning. |

Each session uses an in-memory checkpointer and its session id as the thread id. MCP servers
connect through `langchain-mcp-adapters`.

## Capability matrix

<!-- capabilities:start -->
| Part | Support | How |
| --- | --- | --- |
| `prompt` / `prompt_ref` | native | Passed as `system_prompt`; deepagents adds its own base prompt after it. |
| `model.prefer` | native | First family in the model table becomes the `model` (a `provider:model` string or instance). |
| `model.reasoning` | native | Mapped to Anthropic `effort` or OpenAI `reasoning_effort` by `resolve_model`. |
| `model.min_context` | native | Families whose table entry has a smaller context window are skipped. |
| `params` | emulated | Validated by the core; reach tools and handlers through their context. |
| function tools | native | `StructuredTool`s with the JSON Schema as `args_schema` and the host implementation. |
| tool sets (`use:`) | native | Expanded by the core into function tools. |
| agent tools (sub-agents) | emulated | A tool that runs the sub-agent as its own deep agent session (not the `task` tool, so guards match the tool name). |
| MCP, local (stdio) | native | Connected through `langchain-mcp-adapters` (stdio). |
| MCP, remote (HTTP) | native | Connected through `langchain-mcp-adapters` (Streamable HTTP). |
| MCP, registered (`mcp://`) | native | Resolved by the core to a local or remote server. |
| MCP `tools` allow-list | native | Only listed tools are given to the agent; a listed tool the server lacks fails the session. |
| `skills` | native | Written to a directory mounted at `/skills/` and loaded by the deepagents skills middleware. |
| `on_session_start`, `on_session_end` | emulated | Run by the core around the deep agent session. |
| `before_turn`, `after_turn` | emulated | Run by the core around each `ainvoke`. |
| `before_tool_call`, `after_tool_call` | native | An `awrap_tool_call` middleware gates every tool call, including deepagents built-ins. |
| `before_response` | emulated | Run by the core on the final message before it is returned. |
| extension-defined events | emulated | Fired by the host with `session.dispatch`. |
| guard verdict `ask` | emulated | Resolved by the host approver inside the middleware (no checkpoint interrupt). |
| extension blocks | emulated | Applied by the core (prompt appliers). |
<!-- capabilities:end -->

## Tests and example

- `tests/test_conformance.py` runs the shared conformance suite with `ScriptedChatModel`
  (`agentspec_deepagents.testing`), a chat model that answers from the scenario's script.
- `tests/test_live.py` runs one tool call through a real model on OpenRouter, and is skipped
  unless `OPENROUTER_API_KEY` is set.
- [`examples/support_desk.py`](examples/support_desk.py) runs the repository's
  [support-desk agent](../../../examples/support-desk/config.yaml) offline (`--live` for a real model).
