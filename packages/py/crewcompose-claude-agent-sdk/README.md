# crewcompose-claude-agent-sdk

Runs `agent/v1` agents on the [Claude Agent SDK](https://docs.claude.com/en/api/agent-sdk/overview)
for Python (`claude-agent-sdk`). See [`crewcompose-adapter`](../crewcompose-adapter) for how loading,
binding, guards and sessions work; this package only maps a session onto a `ClaudeSDKClient`.
The Python SDK covers the same surface as the TypeScript one, so the two adapters carry
the same parts.

```python
from crewcompose_adapter import create_agent
from crewcompose_claude_agent_sdk import ClaudeAgentSdkAdapter

agent = await create_agent("config.yaml", ClaudeAgentSdkAdapter(), tools={"lookup_order": lookup_order})
```

## Options

| Option | Meaning |
| --- | --- |
| `models` | Model families the host serves, merged over `DEFAULT_MODELS` (`claude-opus` → `opus`, `claude-sonnet` → `sonnet`, `claude-haiku` → `haiku`). Other families are refused. |
| `model` | Force one Claude Code model name. Recorded as a substitution. |
| `builtin_tools` | Claude Code built-in tools to enable. Default: none, so the agent has only the tools its file declares. |
| `cwd`, `max_turns` | Passed to the SDK. |
| `sdk_options` | Any other `ClaudeAgentOptions` fields (for example `env`), applied last. |
| `transport` | Build a custom SDK `Transport` from the options; the offline tests use it to plug in a fake CLI. |
| `mcp_connect_timeout` | Seconds to wait for MCP servers before checking their allow-lists (default 30). |

The agent's function tools are served by an in-process SDK MCP server named `agent_tools`.
`setting_sources=[]` keeps user and project settings out. Skills are written into a
temporary local plugin.

## Media

A turn with files is one streamed user message of Messages API content blocks, in order:
JPEG, PNG, GIF and WebP images as `image` blocks, PDFs as base64 `document` blocks and
`text/*` files as text `document` blocks. Any other file (another image type, audio,
video) raises `MediaError` before the message is sent. A tool's images reach the model as
MCP `image` content: the `agent_tools` server returns them for function, sub-agent and
remote tools, and the PostToolUse hook reads them from any MCP server's result, passes them
to `after_tool_call`, and replaces a result whose files `io.input` does not accept with an
error. A tool result with any other file fails the call, so the model is told. Claude Code
answers with text only, so every `io.output` modality is unsupported; the conformance
scenario whose script answers with a file is skipped for that reason.

## Capability matrix

<!-- capabilities:start -->
| Part | Support | How |
| --- | --- | --- |
| `prompt` / `prompt_ref` | native | Passed as `system_prompt` (replaces Claude Code's default prompt). |
| `model.prefer` | native | First Claude family becomes the `model` alias (`opus`, `sonnet`, `haiku`); other families are refused. |
| `model.reasoning` | native | Passed as `effort`. |
| `model.min_context` | native | Families whose table entry has a smaller context window are skipped. |
| `model.fallback` (switching models mid-session) | unsupported | Not mapped yet: the SDK's own model fallback is not driven by `model.fallback`, so a declared one is refused. |
| `model.context` (compact, truncate or fail) | unsupported | Not mapped yet: the SDK compacts on its own, so a declared context policy is refused rather than overridden silently. |
| `params` | emulated | Validated by the core; reach tools and handlers through their context. |
| function tools | native | Served by an in-process SDK MCP server (`agent_tools`) with the JSON Schema as `input_schema`. |
| tool sets (`use:`) | native | Expanded by the core into function tools. |
| agent tools (sub-agents) | emulated | A tool that runs the sub-agent in its own SDK session (not an `agents` definition, so guards match the tool name). |
| remote agent tools (`remote:`) | emulated | A tool on the `agent_tools` server that the core binds to the remote agent (A2A, MCP or HTTP). |
| MCP, local (stdio) | native | Passed in `mcp_servers` (stdio). |
| MCP, remote (HTTP) | native | Passed in `mcp_servers` (http). |
| MCP, registered (`mcp://`) | native | Resolved by the core to a local or remote server. |
| MCP `tools` allow-list | emulated | Unlisted tools are denied in PreToolUse (Claude Code has no per-server tool filter); listed tools are checked with `get_mcp_status()` at session start. |
| `skills` | native | Packaged as a local plugin (`plugins`) with `setting_sources=[]`, so only the agent's skills load. |
| `on_session_start`, `on_session_end` | emulated | Run by the core around the SDK client session. |
| `before_turn`, `after_turn` | emulated | Run by the core around each `client.query`. |
| `before_tool_call`, `after_tool_call` | native | PreToolUse (permissionDecision allow/deny) and PostToolUse (updated tool output) hook callbacks. |
| `before_response` | emulated | Run by the core on the `ResultMessage` text before it is returned. |
| extension-defined events | emulated | Fired by the host with `session.dispatch`. |
| guard verdict `ask` | emulated | Resolved by the host approver inside the PreToolUse callback. |
| `limits.max_steps` | unsupported | Not mapped yet: the SDK's `max_turns` is not driven by `max_steps`, so a declared one is refused. |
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

- `tests/test_conformance.py` runs the shared conformance suites (agents and crews) against the real SDK, with
  `FakeClaudeCode` (`crewcompose_claude_agent_sdk.testing`) as its transport. The fake answers
  the control protocol, runs the hook callbacks, calls in-process MCP tools through the SDK,
  runs `agents` sub-agents through the Agent tool, and plays the scenario's script as the model.
- `tests/test_live.py` runs the real CLI against OpenRouter's Anthropic-compatible API, and is
  skipped unless `OPENROUTER_API_KEY` is set.
- [`examples/support_desk.py`](examples/support_desk.py) runs the repository's
  [support-desk agent](../../../examples/support-desk/config.yaml) offline (`--live` for the real CLI).
