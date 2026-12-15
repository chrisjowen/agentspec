# agentspec

`agent/v1` is a generic, extensible `config.yaml` format for defining an agent: its prompt, model preferences, typed parameters, tools, MCP servers, skills, hooks, guards and extensions. Anything external (skills, prompts, extensions, tool sets, guard sets and MCP definitions) is pulled in by reference, such as `skills://skillhub/code-review@1.4`, and pinned in a lock file.

It is a specification, not a runtime: no gateway, no harness wrapper, no session model. Your platform reads these files; this repository defines them and checks them.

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

| Path | What it is |
| --- | --- |
| [`SPEC.md`](SPEC.md) | The normative specification, with what we borrowed from Omnigent (and why) in Appendix A. |
| [`schema/agent.schema.json`](schema/agent.schema.json) | JSON Schema for `agent/v1`, the source of truth for the document's shape. |
| [`schema/extension.schema.json`](schema/extension.schema.json) | JSON Schema for extension manifests (`extension/v1`). |
| [`schema/handlers.schema.json`](schema/handlers.schema.json) | JSON Schema for a runtime's handler catalogue (`handlers/v1`). |
| [`src/`](src) | The reference validator and lock-file resolver: a TypeScript library and the `agentspec` CLI. |
| [`registry/`](registry) | A sample registry in the stub directory layout, holding the `persona@1` and `emoji@1` extensions and the parts the examples use. |
| [`examples/`](examples) | Four agents (`minimal`, `reviewer` with guards, `persona`, `mcp-heavy`) and a sample handler catalogue. |

## The rules in brief

- **One file, nothing hidden.** No inheritance; parts are shared only by reference.
- **Small core, declared extensions.** A top-level key that is not core is an error unless a declared extension owns it, and the block is validated against that extension's schema.
- **Named handlers.** Hooks (observe, cannot block) and guards (allow, deny or ask) name handlers the runtime registers. Unknown handlers are errors.
- **Model preferences only.** No providers, endpoints or credentials.
- **Secrets by name.** `${secret:NAME}` placeholders only; literal credentials are rejected.
- **Reproducible.** `config.lock` records the exact version and content hash of every reference.

## Using the validator

Requires Node.js 22.18 or later.

```sh
npm install
npm run build

# Validate one or more agent files
node dist/cli.js validate examples/*/config.yaml \
  --registry registry --default-registry agentspec \
  --handlers examples/handlers.yaml

# Resolve references into config.lock (next to config.yaml)
node dist/cli.js lock examples/reviewer/config.yaml --registry registry

# Fail if config.lock is missing or stale (for CI)
node dist/cli.js lock examples/reviewer/config.yaml --registry registry --check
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

```sh
npm run check   # typecheck, tests, validate the examples, check their lock files
```

Tests run on Node's built-in test runner directly against the TypeScript sources. CI runs the same checks on Node 22 and 24.
