# @crewcompose/adapter-deepagents

Runs `agent/v1` agents on [LangChain Deep Agents](https://github.com/langchain-ai/deepagentsjs)
(`deepagents` for TypeScript). See [`@crewcompose/adapter`](../adapter) for how loading,
binding, guards and sessions work; this package only maps a session onto `createDeepAgent`.

```ts
import { createAgent } from '@crewcompose/adapter';
import { DeepAgentsAdapter } from '@crewcompose/adapter-deepagents';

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

## Media

Deep Agents carries every `io` modality as LangChain standard content blocks (`image`,
`audio`, `video`, `file`, with base64 data and a MIME type). A turn with files is one user
message of text and media blocks, in order; a final AI message with media blocks comes back
as `result.parts`. A tool result with files is a `ToolMessage` of content blocks: function,
sub-agent and remote tools build it from their parts, and MCP results arrive that way from
`@langchain/mcp-adapters` (MCP `image`, `audio` and blob resources). The guard middleware
passes every tool result's files to `after_tool_call` and refuses any outside `io.input`,
built-ins and MCP tools included, so the model is told rather than shown them. Whether the
model accepts a modality is the provider's business: the harness carries it either way.

## Capability matrix

<!-- capabilities:start -->
| Part | Support | How |
| --- | --- | --- |
| `prompt` / `prompt_ref` | native | Passed as `systemPrompt`; deepagents adds its own base prompt after it. |
| `model.prefer` | native | First family in the model table becomes the `model` (a `provider:model` string or instance). |
| `model.reasoning` | native | Mapped to Anthropic thinking budgets or OpenAI reasoning effort by `resolveModel`. |
| `model.min_context` | native | Families whose table entry has a smaller context window are skipped. |
| `model.fallback` (switching models mid-session) | unsupported | Not mapped yet: failed model calls are not reported to the runtime, so a declared fallback is refused. |
| `model.context` (compact, truncate or fail) | unsupported | Not mapped yet: Deep Agents' summarisation middleware is not driven by `model.context`, so a declared policy is refused. |
| `params` | emulated | Validated by the core; reach tools and handlers through their context. |
| function tools | native | LangChain tools built from the JSON Schema and the host implementation. |
| tool sets (`use:`) | native | Expanded by the core into function tools. |
| agent tools (sub-agents) | emulated | A tool that runs the sub-agent as its own deep agent session (not the `task` tool, so guards match the tool name). |
| remote agent tools (`remote:`) | emulated | A LangChain tool the core binds to the remote agent (A2A, MCP or HTTP). |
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
| `limits.max_steps` | unsupported | Not mapped yet: LangGraph's recursion limit is not driven by `max_steps`, so a declared one is refused. |
| `limits.tokens` | unsupported | Not mapped yet: token usage is not reported to the runtime, so declared token limits are refused. |
| extension blocks | emulated | Applied by the core (prompt appliers). |
| `memory` (recall and remember) | emulated | Recall and remember tools and automatic recall into the turn input, run by the core. |
| `knowledge` (search) | emulated | Search tools and automatic recall into the turn input, run by the core. |
| resuming a stored session | emulated | The core puts the stored turns in the system prompt. |
| `workspace` paths (`cwd`, `read`, `write`, `deny`) | emulated | The core's workspace guard checks every tool call's path arguments in the middleware; the deepagents file tools work on an in-memory filesystem, not the host's. |
| `workspace.network.allow` | emulated | The core's workspace guard checks every tool call's URL arguments in the middleware. |
| `output` (`kind: json`) | emulated | The core adds a `respond` tool whose parameters are the schema, then validates the value and retries. |
| `output` (`kind: ui`, ui@1) | emulated | The core adds a `respond` tool for the ui@1 library's tree; the tree reaches the host unchanged. |
| io: image input | native | Sent as a LangChain standard `image` content block (base64 and MIME type), in turns and tool results. |
| io: audio input | native | Sent as a standard `audio` content block; the chosen model must accept audio. |
| io: video input | native | Sent as a standard `video` content block; the chosen model must accept video. |
| io: file input | native | Sent as a standard `file` content block (for example a PDF); the chosen model must accept the type. |
| io: image output | native | Read from the final AI message's standard `image` content blocks. |
| io: audio output | native | Read from the final AI message's standard `audio` content blocks. |
| io: video output | native | Read from the final AI message's standard `video` content blocks. |
| io: file output | native | Read from the final AI message's standard `file` content blocks. |
<!-- capabilities:end -->

## Crews

In an `orchestrator@1` crew, the lead's local delegates on the same adapter run as deepagents sub-agents through its `task` tool, each with its own prompt, model, tools and guard middleware. A `task` call is reported to the lead's guards under the delegate's name, and the crew's message guards and the delegate's own turn events run around it, exactly as on the coordinated path. Remote delegates, and delegates with MCP servers or skills, become coordinated tools instead (`mode: native` refuses them at load time).

<!-- crew-capabilities:start -->
| Capability | Supported | Meaning |
| --- | --- | --- |
| `native_subagents` | yes | Runs crew delegates as the harness's own sub-agents (orchestrator@1). |
| `parallel_sessions` | yes | Runs several sessions at once (committee@1 `parallel`). |
| `structured_output` | yes | Returns output that follows a JSON Schema. |
| `streaming` | no | Streams a reply as it is produced. |
| `cost_reporting` | no | Reports what each turn cost (crew `limits.budget_usd`). |
| `delegate_usage_reporting` | no | Attributes a native sub-agent's own usage separately from the lead's total turn (CREW_SPEC.md §12). |
<!-- crew-capabilities:end -->

## Tests and example

- `test/conformance.test.ts` runs the shared conformance suite with `ScriptedChatModel`
  (`@crewcompose/adapter-deepagents/testing`), a LangChain chat model that answers from the
  scenario's script. The MCP scenarios connect to a real stdio server.
- `test/live.test.ts` runs one tool call through a real model on OpenRouter, and is skipped
  unless `OPENROUTER_API_KEY` is set:
  `wh-vault run --only OPENROUTER_API_KEY -- npx moon run adapter-deepagents:test`.
- [`examples/support-desk.ts`](examples/support-desk.ts) runs the repository's
  [support-desk agent](../../../examples/support-desk/config.yaml) offline (`--live` for a real model).
