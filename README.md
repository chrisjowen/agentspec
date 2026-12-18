# Crew Compose

`agent/v1` is a generic, extensible `config.yaml` format for defining an agent: its prompt, model preferences (with fallback and a context policy), typed parameters, the shape of its answers (typed JSON, or UI with `ui@1`), tools, MCP servers, skills, hooks, guards, limits and extensions, the workspace it may touch and the secrets it needs. Anything external (skills, prompts, extensions, tool sets, guard sets, MCP definitions, output schemas and UI component libraries) is pulled in by reference, such as `skills://skillhub/code-review@1.4`, and pinned in a lock file.

`crew/v1` is a separate layer for teams of agents: a `crew.yaml` that references agent files (or remote agents other people run, over A2A, MCP or HTTP) and names the interaction pattern that coordinates them, such as `orchestrator@1` (a lead delegating to sub-agents) or `committee@1` (a committee that discusses and votes). Agent files never change to join a crew.

`crew/v2` adds **workflows**, for crews that run for a long time: triggers that wake them (a schedule, a message), templates (one agent instance per task), CLI commands run as real processes (never shell strings), stage graphs with polling, retries and gates a handler, an agent or a person decides, and durable state that survives a restart. [`examples/firstmate`](examples/firstmate) is an always-on supervisor in one crew file, driving `tasks-axi`, `treehouse`, `no-mistakes` and `gh`.

`evals/v1` puts **evals beside the agent**: an agent or crew file names eval suites in `evals`, each a file of example inputs, doubles for its tools, members and commands, and the behaviour expected (tools called, guard verdicts, output fields, text, and named judges). `crewcompose eval` runs them on any harness adapter, offline on the reference adapter in CI, and writes a JSON report and JUnit XML. Runtimes ignore `evals`, and suites are not in the agent's lock. Agent and crew files can also carry catalogue **`metadata`** (title, owner, SPDX licence, tags, icon, links, maturity and localised starter prompts) for registries, galleries and UIs; it never changes behaviour, and maps onto an A2A agent card.

The specification itself is not a runtime: it has no gateway and no session model. This repository defines the formats and checks files against them. It also ships harness adapters that run an `agent/v1` agent, or a `crew/v1` crew, on an existing agent harness: LangChain Deep Agents (TypeScript and Python), the Claude Agent SDK (TypeScript and Python) and the Pi coding agent.

```yaml
# yaml-language-server: $schema=../../schema/agent.schema.json
spec: agent/v1
name: concierge
extensions: [persona@1, ext://crewcompose/emoji@1]
prompt_ref: prompts://crewcompose/concierge@1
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
| [`SPEC.md`](SPEC.md) | The normative `agent/v1` specification, with what we borrowed from Omnigent (and why) in Appendix A. |
| [`CREW_SPEC.md`](CREW_SPEC.md) | The normative `crew/v1` specification: members, remote agents, patterns, messages, outcomes, limits and crew capabilities. |
| [`WORKFLOW_SPEC.md`](WORKFLOW_SPEC.md) | The normative `crew/v2` specification: triggers, templates, commands, workflows, gates, the `supervisor@1` pattern and durable state. |
| [`EVALS_SPEC.md`](EVALS_SPEC.md) | The normative `evals/v1` specification: eval suites beside an agent or crew, fixtures and doubles, expectations, judges, repeats, the `eval-report/v1` report and `crewcompose eval`. |
| [`schema/`](schema) | JSON Schemas for `agent/v1` (the source of truth for the document's shape), `crew/v1`, `crew/v2`, pattern manifests (`pattern/v1`), extension manifests (`extension/v1`), knowledge manifests (`knowledge/v1`), UI component libraries (`ui-library/v1`), handler catalogues (`handlers/v1`), eval suites (`evals/v1`) and eval reports (`eval-report/v1`). The validator packages ship byte-identical copies; their tests fail if the copies drift. |
| [`packages/ts/crewcompose`](packages/ts/crewcompose) | The reference validator and lock-file resolver: a TypeScript library and the `crewcompose` CLI. |
| [`packages/py/crewcompose`](packages/py/crewcompose) | The same validator and resolver in Python, with the same diagnostics and byte-identical lock files (`agent/v1` and `crew/v1`; `crew/v2` is TypeScript only for now). |
| [`packages/ts/adapter`](packages/ts/adapter), [`packages/py/crewcompose-adapter`](packages/py/crewcompose-adapter) | The harness adapter core: load, validate and resolve an agent, bind tools, handlers, secrets and params, and run it through a `HarnessAdapter` strategy. It runs memory and knowledge sources and keeps sessions in a pluggable `SessionStore` (memory and file stores included), so a session can be resumed on any harness. It also runs crews: the coordinator, the pattern strategy interface and registry, composition, and the remote adapter (A2A, MCP, HTTP); and, in TypeScript, `crew/v2` workflows (`createWorkflowCrew`). |
| [`packages/ts/pattern-*`](packages/ts), [`packages/py/crewcompose-pattern-*`](packages/py) | One package per interaction pattern, each built and tested on its own; installing one adds its pattern. `orchestrator@1`, `committee@1`, `parallel@1`, `hierarchy@1`, `review@1`, `loop@1` and `human@1` in both languages, `supervisor@1` (crew/v2) in TypeScript. Together with `crew/v2`'s `pipeline@1` they cover every pattern of Google's [Agent Development Kit](https://adk.dev/workflows/patterns/) (`CREW_SPEC.md` §7.8). |
| [`packages/ts/adapter-deepagents`](packages/ts/adapter-deepagents), [`packages/py/crewcompose-deepagents`](packages/py/crewcompose-deepagents) | Adapters for LangChain Deep Agents. |
| [`packages/ts/adapter-claude-agent-sdk`](packages/ts/adapter-claude-agent-sdk), [`packages/py/crewcompose-claude-agent-sdk`](packages/py/crewcompose-claude-agent-sdk) | Adapters for the Claude Agent SDK. |
| [`packages/ts/adapter-pi`](packages/ts/adapter-pi) | The adapter for the Pi coding agent. |
| [`packages/ts/otel`](packages/ts/otel), [`packages/py/crewcompose-otel`](packages/py/crewcompose-otel) | The `otel@1` extension's handlers: OpenTelemetry traces, metrics and logs for every session, turn, model call, tool call, guard check and crew step, by the GenAI semantic conventions. The adapters load them by themselves whenever an OTLP endpoint is configured. |
| [`packages/ts/mlops`](packages/ts/mlops), [`packages/py/crewcompose-mlops`](packages/py/crewcompose-mlops) | The `mlops@1` extension's handlers: each run, its evaluation scores and the prompt and model versions that produced it, sent to MLflow, Langfuse or Weights & Biases through a named exporter. |
| [`packages/py/crewcompose-kest`](packages/py/crewcompose-kest), [`packages/ts/kest`](packages/ts/kest) | Optional [Kest](https://github.com/eterna2/kest) integration: a `kest` guard (Rego or Cedar policies), hook (a signed lineage) and crew/v2 gate decider, in Python and, through a local sidecar, TypeScript. Kest itself is not bundled. |
| [`conformance/`](conformance) | The adapter conformance scenarios, for agents and for crews, that every adapter in both languages runs against a fake model, the eval runner's scenarios (`conformance/evals/`), plus the stdio MCP server and the fake A2A agent they use. |
| [`registry/`](registry) | A sample registry in the stub directory layout, holding the `persona@1`, `emoji@1`, `kest@1`, `otel@1`, `mlops@1` and `ui@1` extensions, the `openui` component library (`ui-lib://crewcompose/openui`), a `review-verdict` output schema (`schemas://crewcompose/review-verdict`), the standard patterns (`orchestrator@1`, `committee@1`, `parallel@1`, `hierarchy@1`, `review@1`, `loop@1`, `human@1` and `supervisor@1`), and the parts the examples use. |
| [`site/`](site) | The docs and marketing site (Astro Starlight). Its field reference, specification pages and capability matrices are generated from `schema/`, `SPEC.md`, `CREW_SPEC.md`, `WORKFLOW_SPEC.md`, `EVALS_SPEC.md` and the adapter READMEs, and CI validates every YAML example on it. |
| [`playground/`](playground) | The runner behind the site's [playground](https://crewcompose.chrisjowen.net/playground/): it runs visitors' agent and crew files on the Claude Agent SDK, Pi and Deep Agents through a metering proxy to OpenRouter. |
| [`examples/`](examples) | Thirteen agents (`minimal`, `reviewer` with guards, `persona`, `mcp-heavy`, `support-desk`, which every adapter's example runs and which carries catalogue metadata and an eval suite and declares its secrets, `remote-tool`, which calls a remote agent as a tool, `tiered-support`, whose params fill templates and pick its tools, skills, MCP servers and guards with `when:`, `coder`, with a workspace, `telemetry`, with OpenTelemetry and MLflow run tracking, `memory-desk`, with long-term memory, knowledge sources and durable sessions, `long-researcher`, bounded by limits, with model fallback and a context policy, `pr-reviewer`, which answers with a typed verdict, and `trip-planner`, which answers with UI from a component library), nine crews (`research-crew`, an orchestrator; `design-review`, a committee; `mixed-crew`, local and remote members; `kest-crew`, guarded by Kest; `parallel-review`, `hierarchy-launch`, `review-crew`, `refine-crew` (a loop around a review) and `approval-crew` (a person approves), one per newer pattern), `firstmate` (a `crew/v2` supervisor with its host program) and a sample handler catalogue. |

## The rules in brief

- **One file, nothing hidden.** No inheritance; parts are shared only by reference.
- **Small core, declared extensions.** A top-level key that is not core is an error unless a declared extension owns it, and the block is validated against that extension's schema.
- **Named handlers.** Hooks (observe, cannot block) and guards (allow, deny or ask) name handlers the runtime registers. Unknown handlers are errors.
- **Model preferences only.** No providers, endpoints or credentials.
- **Typed answers.** `output` declares a JSON Schema (or, with `ui@1`, a component library) every answer must match; the runtime validates, retries and fails closed, and crews and workflows route on its fields.
- **Secrets by name.** `${secret:NAME}` placeholders only; literal credentials are rejected. A file may declare every secret and host value (`${env:NAME}`) it needs; the runtime checks them all before a session starts, refuses with every missing name at once, and gives each part only the values it uses.
- **A declared boundary.** `workspace` states where the agent works, which paths it may read and write, and which hosts it may reach. The host's sandbox or a runtime guard enforces it, and a boundary that cannot be enforced is refused, not weakened.
- **Reproducible.** `config.lock` records the exact version and content hash of every reference.
- **Memory and knowledge are policy in the file.** `memory` and `knowledge` name providers the runtime registers, with scope, retention and read and write modes; every write and recall passes a guard. Knowledge parts are locked; live stores are recorded as live.
- **Evals beside, not inside.** Eval suites sit next to the agent and run with `crewcompose eval`; runtimes never read them, and every tool is doubled unless a case opts in.

## Workspace and secrets

```yaml
mcp:
  github: { url: https://mcp.example.com/github, headers: { Authorization: "Bearer ${secret:GITHUB_TOKEN}" } }
workspace:
  write: ["src/**", "tests/**", "migrations/**"]        # default: read-only
  deny: [".git/**", "**/.env"]                          # wins over read and write
  network: { allow: [mcp.example.com, "*.npmjs.org"] }  # default: no egress
  enforce: required                                     # refuse to run unbounded
guards:
  before_tool_call:
    - handler: ask-on
      match: { path: "migrations/**", access: write }   # narrow further: ask before writing a migration
secrets:
  GITHUB_TOKEN: { description: Reads issues and pull requests. }
```

The host provides the workspace root (a worktree, a temp directory); paths are globs relative to it. Adapters declare `workspace.fs` and `workspace.network` as native or emulated, and sub-agents and crew members (`overrides.workspace`) only ever get a narrower boundary. `crewcompose secrets config.yaml` (or `crew.yaml`) prints everything a host must provision. See [`examples/coder`](examples/coder) and SPEC.md §6.6 and §10.

## A crew of agents

```yaml
# yaml-language-server: $schema=../../schema/crew.schema.json
spec: crew/v1
name: market-brief
pattern: orchestrator@1
members:
  analyst: { agent: file:./agents/analyst.yaml }
  research:                                   # someone else's agent, over A2A
    description: Deep research on a topic; returns a cited brief.
    remote:
      protocol: a2a
      card: https://agents.example.com/research/.well-known/agent-card.json
      auth: { bearer: "${secret:RESEARCH_AGENT_TOKEN}" }
orchestrator: { lead: analyst }
guards:
  before_message: [{ handler: redact-pii, match: { to: research } }]
```

Every message between members passes through a coordinator that runs the crew's guards, records the transcript and enforces the limits. On Deep Agents and the Claude Agent SDK the orchestrator's local delegates run as the harness's own sub-agents; on Pi, and for remote members, they are coordinated tools. A capability a crew needs and a member lacks is a load-time error, never a silent fallback. See [`CREW_SPEC.md`](CREW_SPEC.md).

## Workflows: a crew that runs for a long time

```yaml
# yaml-language-server: $schema=../../schema/crew-v2.schema.json
spec: crew/v2
name: firstmate
pattern: supervisor@1                                  # on every wake: run the intake, dispatch new items
templates: { worker: { agent: file:./agents/worker.yaml, max: 2, isolation: worktree } }
triggers: [{ id: tick, on: schedule, every: 1m }]
supervisor:
  intake: { do: command:backlog, items: tasks }
  dispatch: { start: workflow:ship, key: "{{item.id}}", input: { task: "{{item}}" } }
commands:
  backlog:  { run: tasks-axi, args: [list, --state, queued], output: toon }
  worktree: { run: treehouse, args: [get, --lease, --json, -b, "fm/{{input.task.id}}"], output: json, idempotency: "wt-{{input.task.id}}" }
  merge:    { run: gh, args: [pr, merge, "{{pr.url}}", --squash] }
workflows:
  ship:
    key: "{{input.task.id}}"
    stages:
      - { id: isolate, do: command:worktree, as: worktree }
      - { id: implement, do: template:worker, cwd: "{{worktree.path}}", prompt: "{{input.task.title}}" }
      # ... validate with no-mistakes, open and watch the pull request ...
      - { id: approve, do: gate:merge }
      - { id: merge, do: command:merge }
    gates: { merge: { by: [human] } }                  # only a person approves a merge
state: { durable: true }
```

Commands are programs and arguments, never shell strings, and every one passes the crew's `before_command` guards. Gates are decided in order by handlers, agents, commands or a person; a stage can poll (`until`), retry, route (`goto` with a `max`, `gate`, `fail`), and `finally` steps always run. The runtime checkpoints each instance after every stage and resumes it after a restart. See [`WORKFLOW_SPEC.md`](WORKFLOW_SPEC.md) and [`examples/firstmate`](examples/firstmate).

## Kest guards (optional)

[Kest](https://github.com/eterna2/kest) can guard an agent or a crew: the `kest` guard checks events against Rego or Cedar policies with Kest's engines, the `kest` hook signs every action into a Kest lineage (an Ed25519-signed Merkle DAG passport) that a crew run's members share, and the `kest@1` extension carries the identity, signing key (by secret name), trust and taint rules.

```yaml
guards:
  before_tool_call:
    - handler: kest
      match: { tool: shell }
      with: { policy: file:../policies/commands.rego }   # or a .cedar policy
hooks:
  after_tool_call:
    - handler: kest
```

Kest is licensed under the PolyForm Shield License 1.0.0, so it is not bundled and nothing depends on it: install it yourself (`pip install "crewcompose-kest[kest]"`) if its terms suit you. Python hosts use [`crewcompose-kest`](packages/py/crewcompose-kest); TypeScript hosts run its sidecar (`crewcompose-kest serve`) and use [`@crewcompose/kest`](packages/ts/kest). See [`examples/kest-crew`](examples/kest-crew) and the [docs page](https://crewcompose.chrisjowen.net/integrations/kest/).

## Running an agent on a harness

```ts
import { createAgent, HandlerRegistry } from '@crewcompose/adapter';
import { DeepAgentsAdapter } from '@crewcompose/adapter-deepagents';

const agent = await createAgent('examples/support-desk/config.yaml', {
  adapter: new DeepAgentsAdapter(), // or ClaudeAgentSdkAdapter, PiAdapter
  handlers: new HandlerRegistry().hook('audit-log', (e) => console.log(e.name, e.tool)).guard('ask-on', () => 'ask'),
  tools: { lookup_order: ({ order_id }) => orders.get(order_id), refund_order: ({ order_id }) => refunds.issue(order_id) },
  approve: async ({ event }) => confirm(`Allow ${event.tool}?`),
});
const result = await agent.run('Where is order A-1001?');

// A crew runs the same way: createCrew(path, { adapter, registry, handlers, memberTools }).run(input)
```

The adapter core loads the file, validates it, resolves every reference and holds it to the lock. It requires a binding for every tool, handler and secret, and runs the hook and guard events. Each adapter maps the rest onto its harness. A part a harness cannot carry is an `UnsupportedFeatureError` before any session starts, never silently dropped. Each adapter's README has a capability matrix that marks every part of `agent/v1` as native, emulated or unsupported. See [`packages/ts/adapter`](packages/ts/adapter) for the design and for how to write an adapter for another harness.

## Using the validator

Requires Node.js 22.18 or later. The Python port runs the same commands as `uv run crewcompose-py ...`. Crew Compose was called agentspec until December 2026; for one release the CLI still answers to `agentspec` and `agentspec-py` as well.

```sh
npm install
npx moon run crewcompose:build

# Validate one or more agent or crew files
npx crewcompose validate examples/*/config.yaml examples/*/crew.yaml \
  --registry registry --default-registry crewcompose \
  --handlers examples/handlers.yaml

# Resolve references into config.lock (next to config.yaml), or crew.lock for a crew
npx crewcompose lock examples/reviewer/config.yaml --registry registry

# Fail if config.lock is missing or stale (for CI)
npx crewcompose lock examples/reviewer/config.yaml --registry registry --check

# Run an agent's eval suites (offline, on the reference adapter) and lock registry suites
npx crewcompose eval examples/support-desk/config.yaml --registry registry --default-registry crewcompose --junit evals.xml
npx crewcompose lock examples/support-desk/config.yaml --registry registry --default-registry crewcompose --evals
# The secrets and environment values an agent or crew needs, through its members and sub-agents
npx crewcompose secrets examples/support-desk/config.yaml --registry registry --default-registry crewcompose
```

| Option | Meaning |
| --- | --- |
| `--registry <dir>` | Stub registry directory laid out as `<kind>/<registry>/<name>/<version>/`. |
| `--default-registry <name>` | Registry for bare references such as `persona@1`. |
| `--registries <file>` | Registries file mapping registry names to directories and remote HTTP registries (SPEC.md §9.6.1); tokens are named as secrets and read from the environment. Replaces `--registry` and `--default-registry`. |
| `--handlers <file>` | The runtime's `handlers/v1` catalogue. Without it, handler names are not checked, and the output says so. |
| `--json` | Machine-readable output (`validate`, `secrets`). |
| `--check` / `--update` | Check the lock is current, or re-resolve to the newest matching versions (`lock`). |
| `--evals` | Lock the file's eval suites into `config.evals.lock` instead of its parts (`lock`). |

Exit status is 0 when valid, 1 when invalid and 2 for usage or input errors (for `eval`: 0 every case passed, 1 a case failed, 2 nothing ran). `crewcompose eval --help` lists its own options (`--adapter`, `--case`, `--repeat`, `--model`, `--report`, `--junit`); see EVALS_SPEC.md §8. Problems are reported as `file:line:column: error [code] /json/pointer: message`; SPEC.md §12.1 and CREW_SPEC.md §15 list the codes.

### As a library

```ts
import { DirectoryRegistry, createLock, serializeLock, validateFile } from 'crewcompose';

const registry = new DirectoryRegistry('registry', { defaultRegistry: 'crewcompose' });
const result = await validateFile('examples/persona/config.yaml', { registry });
if (!result.valid) console.error(result.diagnostics);
```

Registry lookups go through the `RegistryResolver` interface (`resolve(ref) → { version, url, content, integrity }`). `HttpRegistry` resolves from a remote registry over the HTTP profile in SPEC.md §9.6.1, verifying content hashes and caching versions locally; `RegistryChain` routes each registry name to its own resolver. `DirectoryRegistry` and `MemoryRegistry` are stub implementations; implement the interface to plug in any other registry. `file:` references always resolve through `FileResolver`, which enforces containment.

## Development

You need Node.js 22.19 or later (the Pi SDK's minimum) and [uv](https://docs.astral.sh/uv/). moon itself is a dev dependency.

```sh
npm install
uv sync --all-packages
npx moon run :check                 # every package: typecheck/lint, tests, build, examples
npx moon run adapter-pi:test        # one task of one package
npx moon run site:dev               # the docs site, with live reload
npx moon run playground:dev         # the playground runner the site's /playground page calls
```

TypeScript tests run on Node's built-in test runner directly against the sources (packages resolve each other's `src/` through the `crewcompose-source` export condition). Python tests run with pytest. All tests use fake model backends, and the crew scenarios use a fake A2A agent. The optional live tests run one tool call, and a small crew, through a real model on OpenRouter, and are skipped unless `OPENROUTER_API_KEY` is set (for example `wh-vault run --only OPENROUTER_API_KEY -- npx moon run :test`). CI runs `moon run :check` on Node 22 and 24.
