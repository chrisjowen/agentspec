# @crewcompose/adapter

Runs an `agent/v1` agent on any harness. This package is the harness-neutral core;
each harness gets a small adapter package that implements one interface,
`HarnessAdapter` (the strategy pattern):

| Adapter | Package |
| --- | --- |
| LangChain Deep Agents (TypeScript) | [`@crewcompose/adapter-deepagents`](../adapter-deepagents) |
| Claude Agent SDK (TypeScript) | [`@crewcompose/adapter-claude-agent-sdk`](../adapter-claude-agent-sdk) |
| Pi coding agent | [`@crewcompose/adapter-pi`](../adapter-pi) |
| Deep Agents and Claude Agent SDK (Python) | [`packages/py`](../../py/crewcompose-adapter) |

```ts
import { createAgent, HandlerRegistry } from '@crewcompose/adapter';
import { DeepAgentsAdapter } from '@crewcompose/adapter-deepagents';

const handlers = new HandlerRegistry()
  .hook('audit-log', (event) => console.log(event.name, event.tool, event.verdict))
  .guard('ask-on', () => 'ask');

const agent = await createAgent('agents/support/config.yaml', {
  adapter: new DeepAgentsAdapter(),
  handlers,
  tools: { lookup_order: async ({ order_id }) => db.orders.find(order_id) },
  approve: async ({ event }) => askTheUser(`Allow ${event.tool}?`),
});

const session = await agent.startSession({ params: { store: 'Acme' } });
const result = await session.turn('Where is order A-1001?');
await session.close();
```

## What the core does, and what an adapter does

`createAgent` loads the file and checks everything before any session starts:

1. **Load, validate and resolve.** It runs the reference validator, using the
   handler catalogue built from your `HandlerRegistry`. It then resolves every
   reference against the lock file next to the agent file: prompts, skills, tool
   sets, guard sets, MCP definitions, sub-agents and extensions. The result is a
   `ResolvedAgent`. Tool sets and guard sets are expanded in place.
2. **Bind.** It finds a host implementation for every function tool. **Pre-flight**
   resolves every secret and environment value the agent needs (agent/v1 §10.3) from
   `secrets` and `environment` (environment variables by default; `toolSecrets` adds
   what each tool binding needs) and throws `SecretsMissingError` listing every
   missing name and its users at once. A missing optional secret disables the parts
   that use it instead, and `agent.notices` says so. Each extension block must have
   an applier, or be listed in `ignoreExtensions`. Each `type: agent` tool becomes a
   tool that runs the sub-agent on the same adapter.
3. **Check the harness.** `adapter.prepare(agent)` throws `UnsupportedFeatureError`,
   listing every part the harness cannot carry, rather than dropping any of them. It
   throws `BindingError` when none of the `model.prefer` families can be served. A
   `required` workspace the harness cannot enforce (an `unsupported` `workspace.*`
   row, or a local MCP server when the boundary is only emulated) is refused here
   too; a `best_effort` one runs and lands in `agent.notices`.

A declared `workspace` (agent/v1 §6.6) is rooted at `workspaceRoot` (default the
process's working directory). Every tool call passes the core's workspace guard
before the agent's own guards: it reads path arguments (`format: path`, `x-access:
write`) and URL arguments (`format: uri`) from function tools' schemas, and the
adapter's `toolArguments` describe the harness's built-ins. Its denials are guard
denials that hooks see. Sub-agents and crew members get the intersection of their
own boundary and what their parent or crew grants (`overrides.workspace`). A tool
implementation's `context.secrets` and `context.environment` hold only the values
that tool uses.

Each session then runs the agent/v1 events around the harness:

- `on_session_start` runs before the harness session opens, and `on_session_end`
  runs after it closes.
- Each user turn runs `before_turn`, then the harness, then `before_response`,
  then `after_turn`. A `before_turn` deny skips the turn. A `before_response` deny
  withholds the response. An `after_turn` deny ends the session.
- Tool calls happen inside the harness. The adapter reports them through
  `plan.gate.before` and `plan.gate.after` from the harness's own interception
  point (middleware, hook callback or extension event). That way guards also cover
  the harness's built-in tools.
- Guards run in written order, and the first `deny` is final. If any guard says
  `ask`, `approve` is called once. A guard that throws denies, and so does `ask`
  when no approver is configured. Hooks see the final verdict, and a hook that
  throws is reported through `onHookError` while the session carries on.
- `session.dispatch(event, data)` fires extension-defined events, because only the
  host knows when those happen.
- `observe` (on `createAgent` and `createCrew`) sees every evaluated event as a
  `PolicyTrace`: the event and its data, each guard's verdict, the approver's answer,
  the final decision and each hook run. Events nobody watches are reported too, so a
  host can trace a whole session (or crew run) without adding handlers to the file.
- `instrumentation` attaches telemetry and run tracking to every agent, sub-agent,
  crew member and crew bound. By default the core loads
  [`@crewcompose/otel`](../otel) whenever an OTLP endpoint is configured and
  [`@crewcompose/mlops`](../mlops) whenever a file has an `mlops` block (the bundled
  `otel@1` and `mlops@1` extensions); `instrumentation: false` turns both off. A
  harness that knows the model and tokens of a turn returns them as `usage` with its
  text, and they reach `after_turn` (and the telemetry) with `costUsd`.

Memory, knowledge and sessions (SPEC.md §6.7–§6.9) run in the core, so every harness
carries them:

- `memory` and `knowledge` providers are registered on the `HandlerRegistry`
  (`.memory(name, provider)`, `.knowledge(name, provider)`). `InMemoryMemoryProvider`,
  `FileMemoryProvider` and `InMemoryKnowledgeProvider` ship here; knowledge parts are
  indexed by `lexicalIndexer` unless you pass `knowledgeIndexer`.
- The core generates `recall_<name>`, `remember_<name>` and `search_<name>` as bound
  tools, recalls `read: auto` and `search: auto` sources into the turn's input, and runs
  `before_memory_write` and `after_recall` around every write and recall. Each memory is
  bound to the session's `identity` (`startSession({ identity: { user } })`);
  `agent.memories(owner)` and `agent.forget(owner)` inspect and delete what it holds.
- Each session is created in `sessions` (a `SessionStore`; default `MemorySessionStore`,
  or `FileSessionStore` for durable ones) and every finished turn is appended, with filled
  secrets replaced by their placeholders. `agent.resumeSession(id)` replays the stored
  turns into a new harness session: as `plan.history` for adapters that declare
  `sessions.resume` native, otherwise in the prompt.

Params are validated with JSON Schema when the session starts, and defaults are
applied. A param without a `default` is required. Params reach tool
implementations and handlers through their context. When a session is set up,
`agentForSession` fills the agent's `{{params...}}` templates (prompt, tool
descriptions, MCP headers, handler `with:`) and drops the tools, sub-agents, MCP
servers, skills and optional guards whose `when:` does not hold, so the harness
only ever sees the session's view. `renderPrompt` still runs, after the templates.

## Media

An agent that declares `io` (agent/v1 §5.5) takes and gives more than text. A turn is
a string or a list of **message parts**, each text or a file with a media type, and an
`ok` result has the whole response as `parts` beside the joined `text`:

```ts
const result = await session.turn([
  { type: 'text', text: 'Is this covered?' },
  { type: 'file', media_type: 'image/jpeg', data: photoBytes, name: 'bumper.jpg' },
]);
if (result.status === 'ok') {
  for (const part of result.parts) if (part.type === 'file' && part.media_type.startsWith('audio/')) play(part.data!);
}
```

- **Load time.** Each modality `io` declares needs the harness's `io.input.*` or
  `io.output.*` capability; the core checks this itself and throws
  `UnsupportedFeatureError` rather than letting a harness drop media.
- **Each turn.** A part outside `io.input` (modality, `types`, `max_bytes`,
  `max_parts`) throws `MediaError` before any event runs. `before_turn` and
  `before_response` get `parts` (media type, size, name, URL: never bytes) and
  `match: { media }` narrows guards to them. A response with a part outside
  `io.output` comes back `withheld` with `event: 'io'`. An audio-only response has
  `text: ''`.
- **URL parts** are fetched by the host's `fetchMedia(url, part)` option, after the
  `before_turn` guards have seen the URL. Without it a URL part throws `MediaError`.
- **Tools.** A tool implementation may return parts. Each file part of a tool result
  is held to `io.input`, since the model reads it; a refused part fails the call and
  the model is told. Sub-agent tools return the sub-agent's parts, and remote agents
  return A2A file parts or HTTP `parts`. Arguments declared with `contentMediaType`
  and `contentEncoding: base64` show up as `parts` in `before_tool_call`.
- **File params** (`contentMediaType`) accept base64, a URL, or a `FilePart`, and are
  described, never inlined, to `renderPrompt`, extension appliers and guards.
- **Crews.** A message's `attachments` reach the member as file parts after its text,
  and the file parts of its answer come back as the reply's attachments.

`partsFromJson` and `partsToJson` convert to and from the JSON form (`data` as base64)
used on the wire.

## Crews

`createCrew` loads a `crew/v1` file ([`CREW_SPEC.md`](../../../CREW_SPEC.md)) and runs it on the same adapters:

```ts
import { createCrew } from '@crewcompose/adapter';

const crew = await createCrew('examples/research-crew/crew.yaml', {
  adapter: new DeepAgentsAdapter(),
  registry, // resolves orchestrator@1 / committee@1 and agent:// members
  handlers,
  memberTools: { researcher: { search_web: ({ q }) => search(q) } },
});
const result = await crew.run('What changed in 2026?', { onEvent: (e) => console.log(e) });
await crew.close();
```

What the core adds for crews:

- **Loading and binding.** `loadCrew` validates the crew, resolves its pattern manifest and loads each local member's agent file (`file:` or `agent://`), all held to `crew.lock`. `createCrew` binds every local member like `createAgent` does, connects to every remote member (`connectRemote`: A2A, MCP or HTTP), finds the pattern's runner, and checks capabilities, throwing `UnsupportedFeatureError` before anything runs. Each member's own `best_effort` workspace gaps and its `overrides.workspace`'s land in `crew.notices`.
- **The session handle.** A `MemberSession` (`send`, `stream`, `stop`) wraps a local agent session or a remote connection, so patterns treat both alike. Messages are `Envelope`s.
- **The coordinator.** `CrewContext.send` runs `before_message`, records the transcript, starts sessions on first use, enforces `max_messages`, `budget_usd` and the timeout, and runs `after_message`.
- **Pattern strategies.** A `PatternStrategy` (`id`, `major`, optional `check`, `run`) uses only the context. The core holds only the interface and the registry: every pattern is a package of its own (`@crewcompose/pattern-<id>`, exporting `pattern`), which `createCrew` imports when a crew uses it, so installing the package adds the pattern; a missing one fails the load and names the package. `standardPatterns()` is that discovering registry; register your own on it, or `registerPattern` for the whole process. Composite patterns run a member or a nested pattern (`{ pattern, <block> }`) with `CrewContext.runUnit`, in a scope of its own.
- **Native sub-agents.** For an orchestrator, `CrewContext.nativeSubagent` turns a local delegate into a `SubAgentPlan` on the lead's `SessionPlan.subagents`: the delegate's own plan plus a `DelegationGate` the adapter calls around the harness's sub-agent, so the crew's guards and the delegate's turn events still run. Adapters that declare `crew.native_subagents` map these onto their harness; everything else gets a delegate tool (`CrewContext.delegateTool`).

An adapter declares `crew: CrewCapabilities` (`native_subagents`, `parallel_sessions`, `structured_output`, `streaming`, `cost_reporting`, and the optional `delegate_usage_reporting`: whether it can attribute a native sub-agent's own usage separately from the lead's total turn, CREW_SPEC.md §12), and `crewCapabilityTable(crew)` renders it for its README. A `type: agent` tool with `remote:` is bound by the core to a fresh remote connection per call.

## Workflows (crew/v2)

`createWorkflowCrew` loads a `crew/v2` file ([`WORKFLOW_SPEC.md`](../../../WORKFLOW_SPEC.md)) and runs it: triggers, templates (one agent instance per key), declared commands run as real processes, `pipeline@1` workflows with gates, and the `supervisor@1` crew pattern, over a durable state store.

```ts
import { createWorkflowCrew, FileStateStore } from '@crewcompose/adapter';

const crew = await createWorkflowCrew('examples/firstmate/crew.yaml', {
  // One harness for all, or one per agent context ({ kind, name, key, workflow, cwd }),
  // so each template instance can work in its own worktree.
  adapter: (context) => new ClaudeAgentSdkAdapter({ cwd: context.cwd, builtinTools: ['Read', 'Edit', 'Bash'] }),
  registry, // resolves supervisor@1 and agent:// members
  handlers, // hooks, guards and gate handlers (HandlerRegistry.gate) the crew names
  human: { ask: async (request, signal) => askSomeone(request, signal) }, // `by: [human]` gate deciders
  store: new FileStateStore('.crew/state'), // required when the crew says state.durable: true
  params: { repo: '/src/textkit' },
});
await crew.start(); // resumes unfinished instances, arms the schedule triggers
await crew.deliver({ from: 'captain', text: 'add a truncate helper', data: { title: 'Add truncate' } });
// ... later
await crew.stop(); // every instance stops where it is; the next start() resumes it
```

What the core does for workflows:

- **Loading and binding.** `loadCrewV2` validates the file (step targets, stages, gates, bindings, shells, handlers, secrets) and loads every member and template agent, held to `crew.lock`. `createWorkflowCrew` binds each agent once to fail fast, refuses a durable crew on a store that is not, a `human` gate with no `human` channel, an unregistered gate handler and a pattern with no runner. Each member's and template's own `best_effort` workspace gaps and its `overrides.workspace`'s land in `crew.notices`.
- **Commands.** `runCommand` starts the program with its rendered argv (no shell), in its `cwd`, with `env` secrets filled; runs `before_command` and `after_command`; applies `ok_exit`, `timeout` and `retry`; and parses stdout as `text`, `lines`, `json`, `toon` or `exit`. Members and templates that list `commands` get them as tools, through the same guards.
- **The pipeline.** `runPipeline` drives one instance from its checkpoint: `when`, `until` polling, `retry`, `timeout`, `on` routes with `max`, gates and their deciders (handler, agent, command, human), `finally` steps and `output`. It checkpoints after every stage and decision and appends every step to the instance's event log.
- **Templates.** A `template:` step gets the session for its key, started with the step's `cwd` and released when the workflow instance ends; `max` is a semaphore.
- **Patterns.** A `CrewPatternRunner` runs when a trigger without `start` wakes the crew. `supervisor@1` (the `@crewcompose/pattern-supervisor` package, found when installed) dispatches the intake's new items, up to `limits.max_in_flight`.
- **State.** `StateStore` is the seam for durability; `FileStateStore` (JSON checkpoints and JSON Lines event logs) and `MemoryStateStore` ship here.

The Python adapter does not run crew/v2 yet.

## Evals and catalogue metadata

`@crewcompose/adapter/evals` runs the eval suites an agent or crew file names in `evals`
([`EVALS_SPEC.md`](../../../EVALS_SPEC.md)); `crewcompose eval` is its command line. Each case
runs in a fresh session (or crew run, or workflow instance) on the host's harness, with every
tool, MCP tool, crew member and crew/v2 command answered by its double unless the case opts in
with `live: true`. Guards and hooks run for real with the host's handlers, a guard's `ask` is
answered from the case's `human` script, and each expectation is checked against the run's
result and transcript (built from the policy traces). Judges are handlers of kind `judge`:

```ts
import { referenceHost, runEvals } from '@crewcompose/adapter/evals';
const host = referenceHost();               // the reference adapter on a scripted model
host.handlers!.judge('llm-judge', async (request, config) => ({ pass: true, score: 0.9 }));
const report = await runEvals('config.yaml', { host, repeat: 3 });   // eval-report/v1
```

A host for another harness is `{ adapter, handlers, tools }`; `crewcompose eval --adapter
./host.mjs` loads one from a module's default export. The core helps in two small ways:
`AgentOptions.doubles` replaces tools by name (a doubled sub-agent is never bound), and a
harness that knows the model that answered and the tokens it used reports them on its
`HarnessTurn` (`model`, `usage`), so the report shows any substitution.

`ResolvedAgent.metadata` carries the agent's catalogue metadata (`SPEC.md` §3.1). Nothing in
the runtime reads it for behaviour. `agentCard(agent, { url, iconUrl })` maps it onto an A2A
agent card for a runtime that publishes the agent over A2A.

## Writing an adapter

```ts
import { assertSupported, deniedMessage, type HarnessAdapter } from '@crewcompose/adapter';

export const myHarness: HarnessAdapter = {
  id: 'my-harness',
  capabilities, // a CapabilityMatrix: native | emulated | unsupported for every part
  crew: { native_subagents: false, parallel_sessions: true, structured_output: false, streaming: false, cost_reporting: false },
  toolArguments: { read_file: { paths: { path: 'read' } }, shell: { unbounded: true } }, // the built-ins' paths and URLs
  prepare(agent) {
    assertSupported('my-harness', agent, capabilities);
  },
  async createSession(plan) {
    // plan.prompt, plan.model, plan.tools (bound), plan.mcp (secrets filled), plan.skills,
    // plan.gate (report tool calls), plan.params, plan.sessionId, plan.workspace (the
    // working directory to use, when a workspace applies), and plan.subagents
    // (crew delegates, only when crew.native_subagents is true)
    return { send: async (input) => ({ text: '...' }), close: async () => {} };
  },
};
```

A harness that carries media declares the `io.*` rows it supports, implements
`sendParts(parts)` for turns with files, returns `parts` in its `HarnessTurn` when the
model answers with files, calls `tool.invokeParts(args)` instead of `invoke`, and
passes a tool result's parts to `plan.gate.after(call, text, isError, parts)`.

`capabilityTable(capabilities)` renders the matrix for your README. Every adapter
in this repository has a test that keeps its README in step with that table.

## Conformance

`@crewcompose/adapter/conformance` runs the shared scenarios in
[`conformance/scenarios`](../../../conformance/scenarios) against an adapter. The
Python runner reads the same files. Each scenario is an agent file, a script for a
fake model, and the expected results: which tools ran, what hooks recorded, what
the model was shown, the verdicts, and the errors. An adapter's test builds the
adapter around a `ScriptedModel` (a fake model backend), so the suite runs offline:

```ts
import { runConformance } from '@crewcompose/adapter/conformance';
runConformance({ name: 'my-harness', adapter: (script) => myHarnessWithFakeModel(script) });
```

If an adapter marks a part `unsupported`, every scenario that uses that part must
fail at load time with `UnsupportedFeatureError`, and the suite checks this.
`runCrewConformance` does the same for the crew scenarios in
[`conformance/crews`](../../../conformance/crews), with every local member on the
adapter under test and a fake A2A agent for remote members. `liveSmoke(adapter)` runs
one tool call, and `liveCrewSmoke(adapter)` a two-voter committee, through a real model
for the optional live tests.

The `reference` adapter in [`test/reference-adapter.ts`](test/reference-adapter.ts)
is the smallest possible strategy. It has no MCP client, so the MCP scenarios check
that it refuses them.
