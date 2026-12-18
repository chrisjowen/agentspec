# @crewcompose/adapter-pi

Runs `agent/v1` agents on the [Pi coding agent](https://github.com/earendil-works/pi) SDK
(`@earendil-works/pi-coding-agent`). See [`@crewcompose/adapter`](../adapter) for how loading,
binding, guards and sessions work; this package only maps a session onto `createAgentSession`.

```ts
import { createAgent } from '@crewcompose/adapter';
import { PiAdapter } from '@crewcompose/adapter-pi';

const agent = await createAgent('config.yaml', { adapter: new PiAdapter(), tools: { ... } });
```

## Options

| Option | Meaning |
| --- | --- |
| `models` | Model families the host serves, merged over `DEFAULT_MODELS`. A value is a Pi `{ provider, id }` looked up in the model runtime, with its context window. |
| `model` | Force one Pi model (for example the faux provider's). Recorded as a substitution. |
| `modelRuntime` | Pi's model and auth runtime, or a factory for it. Defaults to `ModelRuntime.create()` (Pi's own `auth.json` and `models.json`). |
| `cwd` | Working directory for Pi's built-in tools. |
| `builtinTools` | Pi built-in tools to enable. Default: none, except `read` when the agent has skills, because Pi needs it to open `SKILL.md`. |
| `autoResizeImages` | Whether Pi resizes and re-encodes a turn's images (Pi's `images.autoResize`, default true). |
| `onNotice` | Operator-visible notices; defaults to `console.warn`. |

Each session gets an in-memory session and settings manager and a temporary agent
directory, so nothing from `~/.pi` (extensions, skills, context files) leaks into the
agent. The system prompt replaces Pi's. MCP servers are connected with
`@earendil-works/pi-mcp`, not Pi's MCP extension. That gives the adapter control of the
allow-list, which it checks up front, and calls still go through Pi's tool pipeline, so
the guard extension sees them.

## Media

Pi messages carry text and images only, so `io.input.image` is the one native modality. A
turn's images go to `session.prompt` as `images`, which Pi places after the turn's text
(text and images are not interleaved). Pi resizes them first unless `autoResizeImages` is
false, and leaves out, with a note to the model, an image it cannot process; a model
without image input gets a placeholder instead. Tool results carry images as Pi `image`
content: function, sub-agent and remote tools return them from their parts, and MCP image
content (and image blob resources) arrives through `pi-mcp`'s `toLlmContent`. The guard
extension passes a result's images to `after_tool_call` and replaces a result whose images
`io.input` does not accept, built-ins and MCP tools included, with an error. Pi answers
with text only, so every `io.output` modality is unsupported; the conformance scenarios
whose script answers with a file are skipped for that reason.

## Capability matrix

<!-- capabilities:start -->
| Part | Support | How |
| --- | --- | --- |
| `prompt` / `prompt_ref` | native | Replaces Pi's system prompt through the resource loader. |
| `model.prefer` | native | First family in the model table found in the Pi `ModelRuntime`. |
| `model.reasoning` | native | Passed as Pi `thinkingLevel`; Pi clamps it to what the model supports. |
| `model.min_context` | native | Families whose table entry has a smaller context window are skipped. |
| `model.fallback` (switching models mid-session) | unsupported | Not mapped yet: Pi's own retries are turned off and failed calls are not reported to the runtime, so a declared fallback is refused. |
| `model.context` (compact, truncate or fail) | unsupported | Not mapped yet: Pi's compaction is turned off, so a declared context policy is refused rather than ignored. |
| `params` | emulated | Validated by the core; reach tools and handlers through their context. |
| function tools | native | Registered as Pi custom tools with the JSON Schema as parameters. |
| tool sets (`use:`) | native | Expanded by the core into function tools. |
| agent tools (sub-agents) | emulated | A custom tool that runs the sub-agent in its own Pi session (Pi has no built-in sub-agents). |
| remote agent tools (`remote:`) | emulated | A custom tool the core binds to the remote agent (A2A, MCP or HTTP). |
| MCP, local (stdio) | native | Connected with `@earendil-works/pi-mcp` (stdio); tools are named `mcp__<server>__<tool>`. |
| MCP, remote (HTTP) | native | Connected with `@earendil-works/pi-mcp` (Streamable HTTP). |
| MCP, registered (`mcp://`) | native | Resolved by the core to a local or remote server. |
| MCP `tools` allow-list | native | Only listed tools are registered; a listed tool the server lacks fails the session. |
| `skills` | native | Written to a directory and loaded with `loadSkillsFromDir`; Pi lists them in the prompt and the model reads them with `read`. |
| `on_session_start`, `on_session_end` | emulated | Run by the core around the Pi session. |
| `before_turn`, `after_turn` | emulated | Run by the core around each `session.prompt`. |
| `before_tool_call`, `after_tool_call` | native | An inline extension gates `tool_call` (block) and `tool_result` (replace) for every tool. |
| `before_response` | emulated | Run by the core on the last assistant text before it is returned. |
| extension-defined events | emulated | Fired by the host with `session.dispatch`. |
| guard verdict `ask` | emulated | Resolved by the host approver inside the `tool_call` handler. |
| `limits.max_steps` | unsupported | Not mapped yet: Pi's model calls are not reported to the runtime, so a declared `max_steps` is refused. |
| `limits.tokens` | unsupported | Not mapped yet: token usage is not reported per call, so declared token limits are refused. |
| extension blocks | emulated | Applied by the core (prompt appliers). |
| `memory` (recall and remember) | emulated | Recall and remember tools and automatic recall into the turn input, run by the core. |
| `knowledge` (search) | emulated | Search tools and automatic recall into the turn input, run by the core. |
| resuming a stored session | emulated | The core puts the stored turns in the system prompt. |
| `workspace` paths (`cwd`, `read`, `write`, `deny`) | emulated | The core's workspace guard checks every tool call's path arguments in the `tool_call` handler, Pi's file tools included; `bash` is denied while a required workspace applies. |
| `workspace.network.allow` | emulated | The core's workspace guard checks every tool call's URL arguments in the `tool_call` handler. |
| `output` (`kind: json`) | emulated | The core adds a `respond` tool whose parameters are the schema, then validates the value and retries. |
| `output` (`kind: ui`, ui@1) | emulated | The core adds a `respond` tool for the ui@1 library's tree; the tree reaches the host unchanged. |
| io: image input | native | Passed as Pi `images` on the prompt (after its text) and as `image` content in tool results. |
| io: audio input | unsupported | Pi messages carry text and images only. |
| io: video input | unsupported | Pi messages carry text and images only. |
| io: file input | unsupported | Pi messages carry text and images only. |
| io: image output | unsupported | Pi assistant messages carry text only. |
| io: audio output | unsupported | Pi assistant messages carry text only. |
| io: video output | unsupported | Pi assistant messages carry text only. |
| io: file output | unsupported | Pi assistant messages carry text only. |
<!-- capabilities:end -->

## Crews

Pi has no sub-agents, so in an `orchestrator@1` crew the coordinator gives the lead one custom tool per delegate; each call is a message through the coordinator to the delegate's own Pi session. Each turn's cost comes from Pi's session stats, so a crew can set `limits.budget_usd`.

<!-- crew-capabilities:start -->
| Capability | Supported | Meaning |
| --- | --- | --- |
| `native_subagents` | no | Runs crew delegates as the harness's own sub-agents (orchestrator@1). |
| `parallel_sessions` | yes | Runs several sessions at once (committee@1 `parallel`). |
| `structured_output` | yes | Returns output that follows a JSON Schema. |
| `streaming` | no | Streams a reply as it is produced. |
| `cost_reporting` | yes | Reports what each turn cost (crew `limits.budget_usd`). |
| `delegate_usage_reporting` | no | Attributes a native sub-agent's own usage separately from the lead's total turn (CREW_SPEC.md §12). |
<!-- crew-capabilities:end -->

## Tests and example

- `test/conformance.test.ts` runs the shared conformance suite through `scriptedPiAdapter`
  (`@crewcompose/adapter-pi/testing`). It uses Pi's own faux provider, answering from the
  scenario's script, so the whole Pi agent loop runs offline.
- `test/live.test.ts` runs one tool call through Pi's OpenRouter provider, and is skipped
  unless `OPENROUTER_API_KEY` is set.
- [`examples/support-desk.ts`](examples/support-desk.ts) runs the repository's
  [support-desk agent](../../../examples/support-desk/config.yaml) offline (`--live` for a real model).
