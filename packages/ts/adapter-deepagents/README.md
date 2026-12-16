# @agentspec/adapter-deepagents

Runs `agent/v1` agents on [LangChain Deep Agents](https://github.com/langchain-ai/deepagentsjs)
(`deepagents` for TypeScript). See [`@agentspec/adapter`](../adapter) for how loading,
binding, guards and sessions work; this package only maps a session onto `createDeepAgent`.

```ts
import { createAgent } from '@agentspec/adapter';
import { DeepAgentsAdapter } from '@agentspec/adapter-deepagents';

const agent = await createAgent('config.yaml', {
  adapter: new DeepAgentsAdapter(),
  tools: { lookup_order: ({ order_id }) => orders.get(order_id) },
});
const result = await agent.run('Where is order A-1001?');
```

## Options

| Option | Meaning |
| --- | --- |
| `models` | Model families the host serves, merged over `DEFAULT_MODELS` (`claude-opus`, `claude-sonnet`, `claude-haiku`, `gpt-5`). A value is a `provider:model` string or a chat model instance, with its context window. |
| `model` | Force one model (for example a fake). Recorded as a substitution and reported through `onNotice`. |
| `resolveModel` | Turns a chosen string and `model.reasoning` into what `createDeepAgent` receives. The default maps reasoning to Anthropic thinking budgets or OpenAI reasoning effort. |
| `onNotice` | Operator-visible notices; defaults to `console.warn`. |

Each session builds a deep agent with an in-memory checkpointer and uses its session id
as the thread id, so turns share history. Deep Agents' built-in tools (todos,
filesystem, `task`) stay available, and the guards gate them too.

## Capability matrix

<!-- capabilities:start -->
| Part | Support | How |
| --- | --- | --- |
| `prompt` / `prompt_ref` | native | Passed as `systemPrompt`; deepagents adds its own base prompt after it. |
| `model.prefer` | native | First family in the model table becomes the `model` (a `provider:model` string or instance). |
| `model.reasoning` | native | Mapped to Anthropic thinking budgets or OpenAI reasoning effort by `resolveModel`. |
| `model.min_context` | native | Families whose table entry has a smaller context window are skipped. |
| `params` | emulated | Validated by the core; reach tools and handlers through their context. |
| function tools | native | LangChain tools built from the JSON Schema and the host implementation. |
| tool sets (`use:`) | native | Expanded by the core into function tools. |
| agent tools (sub-agents) | emulated | A tool that runs the sub-agent as its own deep agent session (not the `task` tool, so guards match the tool name). |
| MCP, local (stdio) | native | Connected through `@langchain/mcp-adapters` (stdio). |
| MCP, remote (HTTP) | native | Connected through `@langchain/mcp-adapters` (Streamable HTTP). |
| MCP, registered (`mcp://`) | native | Resolved by the core to a local or remote server. |
| MCP `tools` allow-list | native | Only listed tools are given to the agent; a listed tool the server lacks fails the session. |
| `skills` | native | Written to a directory mounted at `/skills/` and loaded by the deepagents skills middleware. |
| `on_session_start`, `on_session_end` | emulated | Run by the core around the deep agent session. |
| `before_turn`, `after_turn` | emulated | Run by the core around each `invoke`. |
| `before_tool_call`, `after_tool_call` | native | A `wrapToolCall` middleware gates every tool call, including deepagents built-ins. |
| `before_response` | emulated | Run by the core on the final message before it is returned. |
| extension-defined events | emulated | Fired by the host with `session.dispatch`. |
| guard verdict `ask` | emulated | Resolved by the host approver inside the middleware (no checkpoint interrupt). |
| extension blocks | emulated | Applied by the core (prompt appliers). |
<!-- capabilities:end -->

## Tests and example

- `test/conformance.test.ts` runs the shared conformance suite with `ScriptedChatModel`
  (`@agentspec/adapter-deepagents/testing`), a LangChain chat model that answers from the
  scenario's script. The MCP scenarios connect to a real stdio server.
- `test/live.test.ts` runs one tool call through a real model on OpenRouter, and is skipped
  unless `OPENROUTER_API_KEY` is set:
  `wh-vault run --only OPENROUTER_API_KEY -- npx moon run adapter-deepagents:test`.
- [`examples/support-desk.ts`](examples/support-desk.ts) runs the repository's
  [support-desk agent](../../../examples/support-desk/config.yaml) offline (`--live` for a real model).
