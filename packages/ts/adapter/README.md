# @agentspec/adapter

Runs an `agent/v1` agent on any harness. This package is the harness-neutral core;
each harness gets a small adapter package that implements one interface,
`HarnessAdapter` (the strategy pattern):

| Adapter | Package |
| --- | --- |
| LangChain Deep Agents (TypeScript) | [`@agentspec/adapter-deepagents`](../adapter-deepagents) |
| Claude Agent SDK (TypeScript) | [`@agentspec/adapter-claude-agent-sdk`](../adapter-claude-agent-sdk) |
| Pi coding agent | [`@agentspec/adapter-pi`](../adapter-pi) |
| Deep Agents and Claude Agent SDK (Python) | [`packages/py`](../../py/agentspec-adapter) |

```ts
import { createAgent, HandlerRegistry } from '@agentspec/adapter';
import { DeepAgentsAdapter } from '@agentspec/adapter-deepagents';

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
2. **Bind.** It finds a host implementation for every function tool. It fills the
   `${secret:NAME}` placeholders in MCP servers from `secrets` (environment
   variables by default). Each extension block must have an applier, or be listed
   in `ignoreExtensions`. Each `type: agent` tool becomes a tool that runs the
   sub-agent on the same adapter.
3. **Check the harness.** `adapter.prepare(agent)` throws `UnsupportedFeatureError`,
   listing every part the harness cannot carry, rather than dropping any of them. It
   throws `BindingError` when none of the `model.prefer` families can be served.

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

Params are validated with JSON Schema when the session starts, and defaults are
applied. A param without a `default` is required. Params reach tool
implementations and handlers through their context. agent/v1 defines no template
syntax, so the prompt is unchanged unless you pass `renderPrompt`.

## Writing an adapter

```ts
import { assertSupported, deniedMessage, type HarnessAdapter } from '@agentspec/adapter';

export const myHarness: HarnessAdapter = {
  id: 'my-harness',
  capabilities, // a CapabilityMatrix: native | emulated | unsupported for every part
  prepare(agent) {
    assertSupported('my-harness', agent, capabilities);
  },
  async createSession(plan) {
    // plan.prompt, plan.model, plan.tools (bound), plan.mcp (secrets filled), plan.skills,
    // plan.gate (report tool calls), plan.params, plan.sessionId
    return { send: async (input) => ({ text: '...' }), close: async () => {} };
  },
};
```

`capabilityTable(capabilities)` renders the matrix for your README. Every adapter
in this repository has a test that keeps its README in step with that table.

## Conformance

`@agentspec/adapter/conformance` runs the shared scenarios in
[`conformance/scenarios`](../../../conformance/scenarios) against an adapter. The
Python runner reads the same files. Each scenario is an agent file, a script for a
fake model, and the expected results: which tools ran, what hooks recorded, what
the model was shown, the verdicts, and the errors. An adapter's test builds the
adapter around a `ScriptedModel` (a fake model backend), so the suite runs offline:

```ts
import { runConformance } from '@agentspec/adapter/conformance';
runConformance({ name: 'my-harness', adapter: (script) => myHarnessWithFakeModel(script) });
```

If an adapter marks a part `unsupported`, every scenario that uses that part must
fail at load time with `UnsupportedFeatureError`, and the suite checks this.
`liveSmoke(adapter)` runs one tool call through a real model for the optional live
tests.

The `reference` adapter in [`test/reference-adapter.ts`](test/reference-adapter.ts)
is the smallest possible strategy. It has no MCP client, so the MCP scenarios check
that it refuses them.
