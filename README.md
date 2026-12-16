# agentspec

`agent/v1` is a generic, extensible `config.yaml` format for defining an agent: its prompt, model preferences, typed parameters, tools, MCP servers, skills, hooks, guards and extensions. Anything external (skills, prompts, extensions, tool sets, guard sets and MCP definitions) is pulled in by reference, such as `skills://skillhub/code-review@1.4`, and pinned in a lock file.

The specification itself is not a runtime: it has no gateway and no session model. This repository defines the format and checks files against it. It also ships harness adapters that run an `agent/v1` agent on an existing agent harness: LangChain Deep Agents (TypeScript and Python), the Claude Agent SDK (TypeScript and Python) and the Pi coding agent.

```yaml
# yaml-language-server: $schema=../../schema/agent.schema.json
spec: agent/v1
name: concierge
extensions: [persona@1, ext://agentspec/emoji@1]
prompt_ref: prompts://agentspec/concierge@1
model: { prefer: [claude-sonnet], reasoning: medium }
skills: [skills://skillhub/brainstorming]
guards:
  before_tool_call:
    - handler: ask-on
      match: { tool: "shell.*" }
persona: { name: Aunty Chan, tone: "warm, cheeky" }
emoji: { style: sparse }
```

## What's here

This is a [moon](https://moonrepo.dev) monorepo. The TypeScript packages are npm workspaces and the Python packages are a uv workspace.

| Path | What it is |
| --- | --- |
| [`SPEC.md`](SPEC.md) | The normative specification, with what we borrowed from Omnigent (and why) in Appendix A. |
| [`schema/`](schema) | JSON Schemas for `agent/v1` (the source of truth for the document's shape), extension manifests (`extension/v1`) and handler catalogues (`handlers/v1`). The validator packages ship byte-identical copies; their tests fail if the copies drift. |
| [`packages/ts/agentspec`](packages/ts/agentspec) | The reference validator and lock-file resolver: a TypeScript library and the `agentspec` CLI. |
| [`packages/py/agentspec`](packages/py/agentspec) | The same validator and resolver in Python, with the same diagnostics and byte-identical lock files. |
| [`packages/ts/adapter`](packages/ts/adapter), [`packages/py/agentspec-adapter`](packages/py/agentspec-adapter) | The harness adapter core: load, validate and resolve an agent, bind tools, handlers, secrets and params, and run it through a `HarnessAdapter` strategy. |
| [`packages/ts/adapter-deepagents`](packages/ts/adapter-deepagents), [`packages/py/agentspec-deepagents`](packages/py/agentspec-deepagents) | Adapters for LangChain Deep Agents. |
| [`packages/ts/adapter-claude-agent-sdk`](packages/ts/adapter-claude-agent-sdk), [`packages/py/agentspec-claude-agent-sdk`](packages/py/agentspec-claude-agent-sdk) | Adapters for the Claude Agent SDK. |
| [`packages/ts/adapter-pi`](packages/ts/adapter-pi) | The adapter for the Pi coding agent. |
| [`conformance/`](conformance) | The adapter conformance scenarios that every adapter, in both languages, runs against a fake model, plus the stdio MCP server they use. |
| [`registry/`](registry) | A sample registry in the stub directory layout, holding the `persona@1` and `emoji@1` extensions and the parts the examples use. |
| [`site/`](site) | The docs and marketing site (Astro Starlight). Its field reference, specification page and capability matrices are generated from `schema/`, `SPEC.md` and the adapter READMEs, and CI validates every YAML example on it. |
| [`examples/`](examples) | Five agents (`minimal`, `reviewer` with guards, `persona`, `mcp-heavy`, and `support-desk`, which every adapter's example runs) and a sample handler catalogue. |

## The rules in brief

- **One file, nothing hidden.** No inheritance; parts are shared only by reference.
- **Small core, declared extensions.** A top-level key that is not core is an error unless a declared extension owns it, and the block is validated against that extension's schema.
- **Named handlers.** Hooks (observe, cannot block) and guards (allow, deny or ask) name handlers the runtime registers. Unknown handlers are errors.
- **Model preferences only.** No providers, endpoints or credentials.
- **Secrets by name.** `${secret:NAME}` placeholders only; literal credentials are rejected.
- **Reproducible.** `config.lock` records the exact version and content hash of every reference.

## Running an agent on a harness

```ts
import { createAgent, HandlerRegistry } from '@agentspec/adapter';
import { DeepAgentsAdapter } from '@agentspec/adapter-deepagents';

const agent = await createAgent('examples/support-desk/config.yaml', {
  adapter: new DeepAgentsAdapter(), // or ClaudeAgentSdkAdapter, PiAdapter
  handlers: new HandlerRegistry().hook('audit-log', (e) => console.log(e.name, e.tool)).guard('ask-on', () => 'ask'),
  tools: { lookup_order: ({ order_id }) => orders.get(order_id), refund_order: ({ order_id }) => refunds.issue(order_id) },
  approve: async ({ event }) => confirm(`Allow ${event.tool}?`),
});
const result = await agent.run('Where is order A-1001?');
```

The adapter core loads the file, validates it, resolves every reference and holds it to the lock. It requires a binding for every tool, handler and secret, and runs the hook and guard events. Each adapter maps the rest onto its harness. A part a harness cannot carry is an `UnsupportedFeatureError` before any session starts, never silently dropped. Each adapter's README has a capability matrix that marks every part of `agent/v1` as native, emulated or unsupported. See [`packages/ts/adapter`](packages/ts/adapter) for the design and for how to write an adapter for another harness.

## Using the validator

Requires Node.js 22.18 or later. The Python port runs the same commands as `uv run agentspec-py ...`.

```sh
npm install
npx moon run agentspec:build

# Validate one or more agent files
npx agentspec validate examples/*/config.yaml \
  --registry registry --default-registry agentspec \
  --handlers examples/handlers.yaml

# Resolve references into config.lock (next to config.yaml)
npx agentspec lock examples/reviewer/config.yaml --registry registry

# Fail if config.lock is missing or stale (for CI)
npx agentspec lock examples/reviewer/config.yaml --registry registry --check
```

| Option | Meaning |
| --- | --- |
| `--registry <dir>` | Stub registry directory laid out as `<kind>/<registry>/<name>/<version>/`. |
| `--default-registry <name>` | Registry for bare references such as `persona@1`. |
| `--handlers <file>` | The runtime's `handlers/v1` catalogue. Without it, handler names are not checked, and the output says so. |
| `--json` | Machine-readable output (`validate`). |
| `--check` / `--update` | Check the lock is current, or re-resolve to the newest matching versions (`lock`). |

Exit status is 0 when valid, 1 when invalid and 2 for usage or input errors. Problems are reported as `file:line:column: error [code] /json/pointer: message`; SPEC.md §12.1 lists the codes.

### As a library

```ts
import { DirectoryRegistry, createLock, serializeLock, validateFile } from 'agentspec';

const registry = new DirectoryRegistry('registry', { defaultRegistry: 'agentspec' });
const result = await validateFile('examples/persona/config.yaml', { registry });
if (!result.valid) console.error(result.diagnostics);
```

Registry lookups go through the `RegistryResolver` interface (`resolve(ref) → { version, url, content, integrity }`). `DirectoryRegistry` and `MemoryRegistry` are stub implementations; implement the interface to plug in a real registry. `file:` references always resolve through `FileResolver`, which enforces containment.

## Development

You need Node.js 22.19 or later (the Pi SDK's minimum) and [uv](https://docs.astral.sh/uv/). moon itself is a dev dependency.

```sh
npm install
uv sync --all-packages
npx moon run :check                 # every package: typecheck/lint, tests, build, examples
npx moon run adapter-pi:test        # one task of one package
npx moon run site:dev               # the docs site, with live reload
```

TypeScript tests run on Node's built-in test runner directly against the sources (packages resolve each other's `src/` through the `agentspec-source` export condition). Python tests run with pytest. All tests use fake model backends. The optional live tests run one tool call through a real model on OpenRouter, and are skipped unless `OPENROUTER_API_KEY` is set (for example `wh-vault run --only OPENROUTER_API_KEY -- npx moon run :test`). CI runs `moon run :check` on Node 22 and 24.
