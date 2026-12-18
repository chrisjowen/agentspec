# Adapter conformance scenarios

Every harness adapter runs these scenarios, in TypeScript
(`@crewcompose/adapter/conformance`) and in Python (`crewcompose_adapter.conformance`).
Each adapter test supplies a fake model backend that answers from the scenario's
script, so the suite runs offline. Everything else is real: the harness's agent
loop, its tool calling, its hooks, and the MCP servers it connects to.

A scenario is one YAML file:

```yaml
description: A before_tool_call deny stops the call and the model is told it was denied.
files:                       # optional: extra files next to the agent (tool sets, sub-agents, skills, ...)
  sets/text/toolset.yaml: |
    ...
models:                      # optional: the model families the fake serves, for fallback and context policies
  primary: { context_window: 200000 }
  small: { context_window: 1000, tools: false }
agent:                       # the agent file, written as config.yaml
  spec: agent/v1
  ...
requires: [model.fallback]   # optional: parts the scenario exercises; an adapter that marks one unsupported must refuse at load
approve: false               # the approver's answer; omit for no approver
registry: true               # optional: resolve registry references (ui@1, ui-lib://) against the repository's registry/
ignore_extensions: [mood]    # optional
harness_lacks: [io.input.image]   # optional: capability rows to mark unsupported, so the core's refusal runs everywhere
fetch_media: true            # optional: the host fetches URL parts (every URL answers the bytes `fetched`)
session: { params: {}, identity: { user: u1 } }   # params and identity for start_session
store: file                  # optional: the session store, memory (default) or file
memory_seed:                 # optional: items in the `fake` memory provider; `age: 400d` back-dates one
  - { memory: customer, scope: user, id: u1, text: Prefers metric units. }
knowledge_seed:              # optional: documents in the `fake` knowledge provider, by source name
  handbook: [{ path: returns.md, text: Returns need a receipt. }]
turns:
  - input: echo hi           # a user turn, or `dispatch: { event, data }` for an extension event,
                             # or `restart: { prompt?, allow_changed? }` to close the session and
                             # resume it by id on a newly created agent (a process restart)
    model:                   # the fake model's responses for this turn, in order
      - tool_calls: [{ name: echo, args: { text: hi } }]   # `mcp: <server>` for MCP tools
        usage: { input: 150, output: 10, cost_usd: 0.01 }  # optional: what the call reports
      - error: overloaded                                  # or: the call fails with a model error class
      - text: It was denied.
    expect: { status: ok, text: It was denied. }           # also reason_contains, ended, error, verdict,
    # limit, error_class, model, switches;
    # declared output (agent/v1 §5.4): status invalid, output (exact), ui (null for none, else
    # fields of the ui event that must match exactly) and ui_withheld
  - input: what is this?     # `parts` follow the input's text part, in their JSON form (base64 `data`, or `url`)
    parts: [{ type: file, media_type: image/png, data: iVBORw== }]
    model:
      - parts: [{ type: text, text: Here. }, { type: file, media_type: audio/mpeg, data: SUQz }]
    expect: { status: ok, text: Here., parts: [audio/mpeg] }  # `parts`: media types of the result's file parts
expect:
  error: { at: create, type: BindingError }   # or at: session; with message_contains
  tool_runs: [{ tool: echo, args: { text: hi } }]
  records: [before_tool_call:echo=deny]        # what the `record` hook saw: event[:mcp/tool]=verdict[:is_error]; after_ui:<components>=verdict
  approvals: 1
  model_saw: [echo is off limits]              # substrings of the tool results the model received
  model_did_not_see: [...]
  model_saw_media: [image/png]                 # media types of files the model was shown (turns and tool results)
  model_did_not_see_media: [...]
  model_calls: 0
  system_prompt_contains: [...]
  skills_visible: [house-style]
  hook_failures: [boom-hook]
  model_context_contains: [...]                # substrings of the history the last model call was sent
  model_context_lacks: [...]
  session:                                     # what the harness was given for the session, after
    tools: [echo]                              # templates were filled and when: applied
    mcp: []
    skills: [house-style]
    tool_descriptions: { echo: Echo text for Acme. }
  memory_stored: ['customer:user/u1: Prefers metric units.']   # every item in the `fake` provider, in order
  harness_inputs_contain: ['<recalled source="memory:customer">']  # what the harness was sent
  harness_inputs_do_not_contain: [...]
  history_seen: [My name is Ada.]             # a resumed session's history, seeded or in the prompt
  stored_turns: 2                             # turns in the store for the session
  stored_does_not_contain: [conformance-secret]
  notices: [workspace.fs /mcp/fixture]          # what the agent reports to the operator: <part> <pointer>
```

A turn's `status` may also be `limit-exceeded` (with `limit`, e.g. `max_steps`) or `failed` (with
`error_class`, e.g. `refused`), and `model` and `switches` check which family answered and the
model switches the turn made (`{ from, to, reason }`).

Every runner provides the same host:

- **Tools:** `echo` returns `echo: <text>`, `add` returns `a + b`,
  `show_params` returns the session params, `fail` always throws (so
  `after_tool_call` sees a real failure: `:is_error` on its `record`), and `sleep`
  waits `ms` milliseconds unless the call is cancelled (wall-clock limits). `snapshot`
  returns the text `snapshot taken` and a 4-byte PNG (`snapshot.png`), and `measure`
  returns `measured <n> bytes` for its base64 `photo` argument. For the workspace
  and secrets scenarios, `touch` returns `touched: <path>`, `fetch` returns
  `fetched: <url>`, and `show_secrets` returns `secrets: <names>`, the secret names its
  tool context exposes to it (or `none`).
- **Summarisers:** `count-items`, for `model.context.summarizer.handler`.
- **Workspace root:** the scenario's own directory, where `config.yaml` is written.
- **Handlers:** `record` (hook), `boom-hook` (hook that throws), `allow`, `ask-on`,
  `deny-on` (takes `with.reason`) and `boom` (a guard that throws).
- **Secrets:** `TEST_TOKEN` is `conformance-secret`.
- **Providers:** the memory provider `fake` (in memory; its `write: auto` keeps each input
  line that starts with `remember:`), the memory provider `leaky` (a faulty one that
  answers from another user's scope) and the knowledge provider `fake` (in memory).
- **Session stores:** `store: memory` shares one `MemorySessionStore` across a restart;
  `store: file` reopens a `FileSessionStore` on the same directory. Stores themselves are
  checked by the session store suite (`runSessionStoreConformance` /
  `session_store_conformance_test`), which any optional backend package can run.
- **Fixtures:** `@@FIXTURES@@` in a scenario becomes the path of
  [`fixtures/`](fixtures). That directory holds `mcp-server.mjs`, a dependency-free
  stdio MCP server with the tools `echo`, `shout`, `whoami` (its `FIXTURE_SECRET`), `where`
  (its `FIXTURE_REGION`) and `snapshot` (MCP image content), and `a2a-server.mjs`, a
  fake remote agent. A scenario with `remote: true` starts the latter, and `@@A2A@@`
  becomes its base URL.

A scripted model answers a declared output by calling the generated `respond` tool, since
every adapter here emulates it; scenarios 42 to 49 cover typed JSON, retries, failing closed,
optional output, a ui@1 tree with a custom component, `after_ui` guards, the component
allow-list and a sub-agent's typed result.

The runner also applies one rule to every scenario. If the agent uses a part the
adapter's capability matrix marks `unsupported` (or one its `requires` names), or a
`limits.budget_usd` on an adapter without `cost_reporting`, the scenario must fail at
load time with `UnsupportedFeatureError`; this includes the sub-agents it calls as tools.

## Crew scenarios

[`crews/`](crews) holds the `crew/v1` scenarios. Every adapter runs them too, with each
local member on the adapter under test and one scripted model shared by the whole crew,
in order. A scripted call that names a delegate is a delegation: adapters with native
sub-agents turn it into their own (Deep Agents' `task`, the Claude Agent SDK's Agent
tool), and the others call the delegate's coordinated tool. Both must produce the same
messages and records.

```yaml
description: The lead delegates to a researcher, then answers.
remote: true                 # start the fake A2A agent; @@A2A@@ becomes its base URL
files:                       # the member agent files
  agents/lead.yaml: |
    ...
crew:                        # the crew file, written as crew.yaml
  spec: crew/v1
  ...
input: What changed in 2026?
model:                       # the fake model's responses for the whole run
  - tool_calls: [{ name: researcher, args: { prompt: Find what changed. } }]
  - text: Prices fell.
  - text: 'Final: prices fell.'
expect:
  error: { at: create, type: UnsupportedFeatureError }   # or at: run
  status: ok                                             # or no-decision
  text: 'Final: prices fell.'
  decision: approve
  votes: { a: approve, b: reject }
  messages:                                              # the transcript, in order
    - { from: user, to: lead, contains: What changed }
  records: ['conformance-crew: before_message:user->lead=allow', 'lead: before_tool_call:researcher=allow']
  tool_runs: [...]
  model_saw: [...]
  system_prompt_contains: [...]
  remote_received: [Find what changed.]                  # what the fake A2A agent was sent
  remote_auth: Bearer conformance-secret
  notices: [workspace.fs /members/writer/overrides/workspace]  # what the crew reports: <part> <pointer>
```

The host is the agent scenarios' (`record`, `allow`, `ask-on`, `deny-on`; `TEST_TOKEN`),
plus the tools `search` and `touch`; the workspace root is the crew file's directory. A `record` entry is `<agent or crew name>: <event>[:<from>-><to>
or :<tool>]=<verdict>`. [`fixtures/a2a-server.mjs`](fixtures/a2a-server.mjs) is a
dependency-free fake remote agent: an A2A agent card, `message/send` and
`message/stream`, a plain HTTP endpoint, and `/_received` to see what it was sent.

The runner applies one more rule: when the crew asks for a capability the adapter lacks
(`limits.budget_usd` needs `cost_reporting`, `committee.parallel` needs
`parallel_sessions`, `orchestrator.mode: native` needs `native_subagents`), the scenario
must fail at load time with `UnsupportedFeatureError`.

## Eval scenarios

[`evals/`](evals) is the conformance suite for `crewcompose eval` ([`EVALS_SPEC.md`](../EVALS_SPEC.md)),
run by the eval runner in both languages (`@crewcompose/adapter/conformance` `runEvalConformance`,
and `crewcompose_adapter.conformance`). Each scenario is a directory holding an agent or crew file
whose `evals` names a suite beside it, and an `expected.yaml`:

```yaml
description: Tool doubles answer by condition, and each expectation is checked.
subject: config.yaml          # the agent or crew file the runner evaluates
error: input                  # optional: the run must stop before anything runs (exit 2)
cases:                        # what the report must say, per case
  doubled-tool:
    passed: false
    attempts: 1               # optional: the number of attempts reported
    expectations: [true, false]   # attempt 1: whether each expectation passed, in order
    exceeded: [max_tool_calls]    # optional: the case's caps attempt 1 went over
```

The runner's host is the reference adapter on the scripted model (each case's `script`), the
sample handlers of `examples/handlers.yaml` (`record`, `audit-log`, `status-log`, `allow`,
`ask-on`, `deny-on`, `redact-pii` and the judge `keyword-judge`), the judge `boom-judge`, which
always throws, and the repository's sample registry for crew patterns. Scenarios cover tool and
MCP doubles, live sub-agents, guards with scripted people, every expectation form, case caps,
starter prompts, repeats, model overrides, judges failing closed, crew/v1 member doubles and
message guards, crew/v2 command doubles and gates (TypeScript only: the Python runtime has no
crew/v2), and an invalid suite.

## Registry cases

[`registry/`](registry) is the conformance suite for the HTTP registry profile
(SPEC.md §9.6.1), run by `HttpRegistry` in both languages
(`packages/ts/crewcompose/test/http-registry.test.ts` and
`packages/py/crewcompose/tests/test_http_registry.py`).
[`fixtures/registry-server.mjs`](fixtures/registry-server.mjs) is the reference server: it
serves any directory in the `DirectoryRegistry` layout (`<kind>/<registry>/<name>/<version>/`)
over the profile, serves a part's static `index.json` instead when there is one, requires a
bearer token when the `REGISTRY_TOKEN` environment variable is set, and answers `/_received`
with the requests it was sent. When the `yaml` package is installed it also copies each version's
catalogue `metadata` into the index (SPEC.md §3.1.3), with a `file:` icon as its path inside the
version. Run it over the repository's example registry with
`node conformance/fixtures/registry-server.mjs registry`.

- `registry/parts/` is served as the registry `remote`: `skills://remote/code-review` has
  1.3.0, 1.4.2 (a tree with a nested file) and 2.0.0-rc.1; `prompts://remote/greeting` has
  1.0.0; `skills://remote/tampered` has a static index that lists the wrong hash.
- `registry/local/` is a directory registry `local`, for resolver chains.
- `registry/agent.yaml` uses both; locking it through a chain of the two must write
  `registry/agent.lock` byte for byte.

Each implementation checks: resolving to the exact version, canonical URL and content;
version constraints (§9.3, including pre-releases); rejecting content whose hash differs from
the index; serving a cached version again without downloading it (and an exact version with no
request at all); the byte-identical lock file; the bearer token coming from a named secret
(never a literal, never in a URL, never in an error message); and an unknown registry name
failing with `unknown-registry`.
