# Adapter conformance scenarios

Every harness adapter runs these scenarios, in TypeScript
(`@agentspec/adapter/conformance`) and in Python (`agentspec_adapter.conformance`).
Each adapter test supplies a fake model backend that answers from the scenario's
script, so the suite runs offline. Everything else is real: the harness's agent
loop, its tool calling, its hooks, and the MCP servers it connects to.

A scenario is one YAML file:

```yaml
description: A before_tool_call deny stops the call and the model is told it was denied.
files:                       # optional: extra files next to the agent (tool sets, sub-agents, skills, ...)
  sets/text/toolset.yaml: |
    ...
agent:                       # the agent file, written as config.yaml
  spec: agent/v1
  ...
approve: false               # the approver's answer; omit for no approver
ignore_extensions: [mood]    # optional
session: { params: {} }      # params for start_session
turns:
  - input: echo hi           # a user turn, or `dispatch: { event, data }` for an extension event
    model:                   # the fake model's responses for this turn, in order
      - tool_calls: [{ name: echo, args: { text: hi } }]   # `mcp: <server>` for MCP tools
      - text: It was denied.
    expect: { status: ok, text: It was denied. }           # also reason_contains, ended, error, verdict
expect:
  error: { at: create, type: BindingError }   # or at: session; with message_contains
  tool_runs: [{ tool: echo, args: { text: hi } }]
  records: [before_tool_call:echo=deny]        # what the `record` hook saw: event[:mcp/tool]=verdict[:is_error]
  approvals: 1
  model_saw: [echo is off limits]              # substrings of the tool results the model received
  model_did_not_see: [...]
  model_calls: 0
  system_prompt_contains: [...]
  skills_visible: [house-style]
  hook_failures: [boom-hook]
```

Every runner provides the same host:

- **Tools:** `echo` returns `echo: <text>`, `add` returns `a + b`,
  `show_params` returns the session params, and `fail` always throws (so
  `after_tool_call` sees a real failure: `:is_error` on its `record`).
- **Handlers:** `record` (hook), `boom-hook` (hook that throws), `allow`, `ask-on`,
  `deny-on` (takes `with.reason`) and `boom` (a guard that throws).
- **Secrets:** `TEST_TOKEN` is `conformance-secret`.
- **Fixtures:** `@@FIXTURES@@` in a scenario becomes the path of
  [`fixtures/`](fixtures). That directory holds `mcp-server.mjs`, a dependency-free
  stdio MCP server with the tools `echo`, `shout` and `whoami`, and `a2a-server.mjs`, a
  fake remote agent. A scenario with `remote: true` starts the latter, and `@@A2A@@`
  becomes its base URL.

The runner also applies one rule to every scenario. If the agent uses a part the
adapter's capability matrix marks `unsupported`, the scenario must fail at load
time with `UnsupportedFeatureError`.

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
```

The host is the agent scenarios' (`record`, `allow`, `ask-on`, `deny-on`; `TEST_TOKEN`),
plus the tool `search`. A `record` entry is `<agent or crew name>: <event>[:<from>-><to>
or :<tool>]=<verdict>`. [`fixtures/a2a-server.mjs`](fixtures/a2a-server.mjs) is a
dependency-free fake remote agent: an A2A agent card, `message/send` and
`message/stream`, a plain HTTP endpoint, and `/_received` to see what it was sent.

The runner applies one more rule: when the crew asks for a capability the adapter lacks
(`limits.budget_usd` needs `cost_reporting`, `committee.parallel` needs
`parallel_sessions`, `orchestrator.mode: native` needs `native_subagents`), the scenario
must fail at load time with `UnsupportedFeatureError`.
