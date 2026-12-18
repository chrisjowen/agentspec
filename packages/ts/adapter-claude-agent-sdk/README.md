# @crewcompose/adapter-claude-agent-sdk

Runs `agent/v1` agents on the [Claude Agent SDK](https://docs.claude.com/en/api/agent-sdk/overview)
for TypeScript (`@anthropic-ai/claude-agent-sdk`, which drives the Claude Code CLI). See
[`@crewcompose/adapter`](../adapter) for how loading, binding, guards and sessions work; this
package only maps a session onto `query()` in streaming-input mode, so one CLI process serves
the whole session.

```ts
import { createAgent } from '@crewcompose/adapter';
import { ClaudeAgentSdkAdapter } from '@crewcompose/adapter-claude-agent-sdk';

const agent = await createAgent('config.yaml', { adapter: new ClaudeAgentSdkAdapter(), tools: { ... } });
```

## Options

| Option | Meaning |
| --- | --- |
| `models` | Model families the host serves, merged over `DEFAULT_MODELS` (`claude-opus` → `opus`, `claude-sonnet` → `sonnet`, `claude-haiku` → `haiku`). Other families are refused. |
| `model` | Force one Claude Code model name. Recorded as a substitution. |
| `builtinTools` | Claude Code built-in tools to enable (`Read`, `Bash`, ...). Default: none, so the agent has only the tools its file declares. |
| `cwd`, `maxTurns` | Passed to the SDK. |
| `sdkOptions` | Any other SDK `Options` (for example `env`), applied last. |
| `pathToClaudeCodeExecutable`, `spawnClaudeCodeProcess` | Passed to the SDK; the offline tests use them to run a fake CLI. |
| `mcpConnectTimeoutMs` | How long to wait for MCP servers before checking their allow-lists (default 30s). |

The agent's function tools (and its sub-agents) are served by an in-process MCP server named
`agent_tools`. It lists each tool's exact JSON Schema; the SDK's `tool()` helper needs zod.
Claude Code names those tools `mcp__agent_tools__<name>`; guards match the agent's own name.
`settingSources: []` keeps user and project settings out. Skills are written into a
temporary local plugin. Anything a PreToolUse hook did not allow is denied by `canUseTool`.

## Media

A turn with files is one streamed user message of Messages API content blocks, in order:
JPEG, PNG, GIF and WebP images as `image` blocks, PDFs as base64 `document` blocks and
`text/*` files as text `document` blocks. Any other file (another image type, audio,
video) throws `MediaError` before the message is sent. A tool's images reach the model as
MCP `image` content: the `agent_tools` server returns them for function, sub-agent and
remote tools, and the PostToolUse hook reads them from any MCP server's result, passes them
to `after_tool_call`, and replaces a result whose files `io.input` does not accept with an
error. A tool result with any other file fails the call, so the model is told. Claude Code
answers with text only, so every `io.output` modality is unsupported; the conformance
scenarios whose script answers with a file are skipped for that reason.

## Capability matrix

<!-- capabilities:start -->
| Part | Support | How |
| --- | --- | --- |
| `prompt` / `prompt_ref` | native | Passed as `systemPrompt` (replaces Claude Code's default prompt). |
| `model.prefer` | native | First Claude family becomes the `model` alias (`opus`, `sonnet`, `haiku`); other families are refused. |
| `model.reasoning` | native | Passed as `effort`. |
| `model.min_context` | native | Families whose table entry has a smaller context window are skipped. |
| `model.fallback` (switching models mid-session) | unsupported | Not mapped yet: the SDK's own model fallback is not driven by `model.fallback`, so a declared one is refused. |
| `model.context` (compact, truncate or fail) | unsupported | Not mapped yet: the SDK compacts on its own, so a declared context policy is refused rather than overridden silently. |
| `params` | emulated | Validated by the core; reach tools and handlers through their context. |
| function tools | native | Served by an in-process SDK MCP server (`agent_tools`) with the exact JSON Schema. |
| tool sets (`use:`) | native | Expanded by the core into function tools. |
| agent tools (sub-agents) | emulated | A tool that runs the sub-agent in its own SDK session (not an `agents` definition, so guards match the tool name). |
| remote agent tools (`remote:`) | emulated | A tool on the `agent_tools` server that the core binds to the remote agent (A2A, MCP or HTTP). |
| MCP, local (stdio) | native | Passed in `mcpServers` (stdio). |
| MCP, remote (HTTP) | native | Passed in `mcpServers` (http). |
| MCP, registered (`mcp://`) | native | Resolved by the core to a local or remote server. |
| MCP `tools` allow-list | emulated | Unlisted tools are denied in PreToolUse (Claude Code has no per-server tool filter); listed tools are checked with `mcpServerStatus()` at session start. |
| `skills` | native | Packaged as a local plugin (`plugins`) with `settingSources: []`, so only the agent's skills load. |
| `on_session_start`, `on_session_end` | emulated | Run by the core around the SDK session. |
| `before_turn`, `after_turn` | emulated | Run by the core around each streamed user message. |
| `before_tool_call`, `after_tool_call` | native | PreToolUse (permissionDecision allow/deny) and PostToolUse (updated tool output) hook callbacks. |
| `before_response` | emulated | Run by the core on the `result` text before it is returned. |
| extension-defined events | emulated | Fired by the host with `session.dispatch`. |
| guard verdict `ask` | emulated | Resolved by the host approver inside the PreToolUse callback. |
| `limits.max_steps` | unsupported | Not mapped yet: the SDK's `maxTurns` is not driven by `max_steps`, so a declared one is refused. |
| `limits.tokens` | unsupported | Not mapped yet: token usage is not reported per call, so declared token limits are refused. |
| extension blocks | emulated | Applied by the core (prompt appliers). |
| `memory` (recall and remember) | emulated | Recall and remember tools and automatic recall into the turn input, run by the core. |
| `knowledge` (search) | emulated | Search tools and automatic recall into the turn input, run by the core. |
| resuming a stored session | emulated | The core puts the stored turns in the system prompt. |
| `workspace` paths (`cwd`, `read`, `write`, `deny`) | emulated | The core's workspace guard checks every tool call's path arguments in PreToolUse, Claude Code's file tools included; Bash is denied while a required workspace applies. |
| `workspace.network.allow` | emulated | The core's workspace guard checks every tool call's URL arguments in PreToolUse, WebFetch included. |
| `output` (`kind: json`) | emulated | The core adds a `respond` tool whose parameters are the schema, then validates the value and retries. |
| `output` (`kind: ui`, ui@1) | emulated | The core adds a `respond` tool for the ui@1 library's tree; the tree reaches the host unchanged. |
| io: image input | native | JPEG, PNG, GIF and WebP as `image` blocks in the user message; tool results return them as MCP `image` content. |
| io: audio input | unsupported | Claude Code passes no audio to the model. |
| io: video input | unsupported | Claude Code passes no video to the model. |
| io: file input | native | PDF and text files as `document` blocks in the user message; tool results carry images only. |
| io: image output | unsupported | Claude Code answers with text only. |
| io: audio output | unsupported | Claude Code answers with text only. |
| io: video output | unsupported | Claude Code answers with text only. |
| io: file output | unsupported | Claude Code answers with text only. |
<!-- capabilities:end -->

## Crews

In an `orchestrator@1` crew, the lead's local delegates on the same adapter run as `agents` sub-agents through Claude Code's Agent tool. Their tools are served on the in-process server as `<delegate>__<tool>`, gated by the delegate's own guards, and PreToolUse lets only that sub-agent call them (it checks `agent_type`). An Agent call is reported to the lead's guards under the delegate's name, with the crew's message guards and the delegate's turn events around it. Each turn reports `total_cost_usd`, so a crew can set `limits.budget_usd`.

<!-- crew-capabilities:start -->
| Capability | Supported | Meaning |
| --- | --- | --- |
| `native_subagents` | yes | Runs crew delegates as the harness's own sub-agents (orchestrator@1). |
| `parallel_sessions` | yes | Runs several sessions at once (committee@1 `parallel`). |
| `structured_output` | yes | Returns output that follows a JSON Schema. |
| `streaming` | no | Streams a reply as it is produced. |
| `cost_reporting` | yes | Reports what each turn cost (crew `limits.budget_usd`). |
| `delegate_usage_reporting` | no | Attributes a native sub-agent's own usage separately from the lead's total turn (CREW_SPEC.md §12). |
<!-- crew-capabilities:end -->

## Tests and example

- `test/conformance.test.ts` runs the shared conformance suite against the real SDK, with
  `spawnClaudeCodeProcess` returning a fake Claude Code CLI (`@crewcompose/adapter-claude-agent-sdk/testing`).
  The fake speaks the SDK's stream-json control protocol: initialize, `mcp_status`,
  hook callbacks and `mcp_message` tool calls. It plays the scenario's script as the model.
- `test/live.test.ts` runs the real CLI against OpenRouter's Anthropic-compatible API, and is
  skipped unless `OPENROUTER_API_KEY` is set.
- [`examples/support-desk.ts`](examples/support-desk.ts) runs the repository's
  [support-desk agent](../../../examples/support-desk/config.yaml) offline (`--live` for the real CLI).
