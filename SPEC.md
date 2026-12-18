# agent/v1: Agent Configuration Specification

Status: draft · internal

This document defines `agent/v1`, a declarative, harness-neutral format for describing an AI agent in one YAML file, conventionally named `config.yaml`. It covers the agent's prompt, model preferences and policies, typed parameters, the shape of its answers, the media it accepts and produces, tools, MCP servers, skills, memory and knowledge sources, session persistence, workspace, hooks, guards, limits, extensions and the secrets it needs, and how external parts are referenced and locked.

`agent/v1` is a specification, not a runtime. It does not run agents, choose providers, hold credentials, sandbox processes or define conversations or transport. An agent file can *state* what it needs (the boundary it works within, the secrets it uses, and what it asks of memory, knowledge and session persistence, §6.7–§6.9) so a runtime can check and enforce it, and bind those requests to stores it chooses. A *runtime* (the platform that reads these files) owns all of that.

The JSON Schema [`schema/agent.schema.json`](schema/agent.schema.json) is the source of truth for the document's shape. This document adds the rules that JSON Schema cannot express. The reference validator in this repository implements both.

An agent file describes one agent. Teams of agents, and how they interact, are described by `crew/v1` ([`CREW_SPEC.md`](CREW_SPEC.md)), a separate layer that references agent files and never changes them.

## 1. Conventions

The key words MUST, MUST NOT, REQUIRED, SHOULD, SHOULD NOT, MAY and OPTIONAL are to be read as described in RFC 2119 and RFC 8174 when, and only when, they appear in capitals.

- **Agent file**: a YAML document conforming to this specification.
- **Runtime**: software that loads agent files and runs agents.
- **Validator**: software that checks agent files against this specification without running them.
- **Part**: anything an agent file pulls in by reference: a prompt, skill, extension, tool set, guard set, MCP server definition, output schema, UI component library or sub-agent file.
- **Registry**: a service that serves parts by name and version. This specification defines how parts are named, not how a registry is implemented (see §9.6).
- **Handler**: a named piece of runtime code that a hook or guard invokes.
- **Provider**: a named memory store or live knowledge store the runtime registers, like a handler (§6.7, §6.8).
- **Message part**: one piece of a message between the user, the agent and its tools: text, or a file (a **file part**) with a media type (§5.5). Unrelated to parts pulled in by reference.

A conforming runtime MUST reject any agent file that a conforming validator rejects. Every rule in this specification that makes a file invalid is an error; `agent/v1` has no warnings. Nothing in an invalid file is loaded.

## 2. Document

An agent file MUST be a single YAML 1.2 document whose root is a mapping. JSON is valid YAML 1.2 and is therefore an acceptable encoding. The file MUST be UTF-8.

- Duplicate keys in any mapping MUST be rejected.
- Values use the YAML 1.2 core schema: strings, numbers, booleans, null, sequences and mappings. Implementations MUST NOT apply YAML 1.1 type coercions (for example `yes` → `true` or timestamps).
- Anchors and aliases MAY be used within one file. They are a YAML convenience and have no meaning in `agent/v1`; the document is validated after aliases are expanded. The YAML 1.1 merge key `<<` is not supported and is an unknown key.

An agent file MAY start with a `yaml-language-server` comment that points at `agent.schema.json`, so editors offer completion and inline errors:

```yaml
# yaml-language-server: $schema=../schema/agent.schema.json
```

## 3. Top level

```yaml
spec: agent/v1                 # REQUIRED
name: reviewer                 # REQUIRED
version: 1.2.0
description: Reviews pull requests for correctness and tests.
extensions: [persona@1]
prompt: You are a careful reviewer.   # or prompt_ref
model: { prefer: [claude-opus], reasoning: high }
io: { input: { image: true } }
params: { repo: { type: string } }
tools: {}
mcp: { github: { url: https://mcp.example.com/github, headers: { Authorization: "Bearer ${secret:GITHUB_TOKEN}" } } }
skills: []
hooks: {}
guards: {}
memory: {}
knowledge: {}
session: { durable: true }
metadata: { title: Reviewer }  # catalogue metadata (§3.1)
evals: [file:./evals/review.yaml]   # eval suites (§3.2)
limits: { max_steps: 40, budget_usd: 5 }
workspace: { write: ["src/**"], network: { allow: [mcp.example.com] } }
secrets: { GITHUB_TOKEN: { description: Reads issues. } }
environment: { AWS_REGION: { description: Docs bucket region, default: eu-west-1 } }
output: { schema_ref: file:./schemas/review.json }  # typed answer shape (§5.4)
persona: { name: Aunty Chan }  # owned by the persona extension
```

| Key | Type | Required | Section |
| --- | --- | --- | --- |
| `spec` | the string `agent/v1` | yes | §11 |
| `name` | string, `^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$` | yes | |
| `version` | semantic version 2.0.0 string | no | |
| `description` | string | no | |
| `extensions` | sequence of extension references | no | §8 |
| `prompt` | non-empty string | one of `prompt`, `prompt_ref` | §4 |
| `prompt_ref` | prompt reference | one of `prompt`, `prompt_ref` | §4 |
| `model` | mapping | no | §5 |
| `io` | mapping | no | §5.5 |
| `params` | mapping | no | §5.1 |
| `tools` | mapping | no | §6 |
| `mcp` | mapping | no | §6.4 |
| `skills` | sequence of skill references | no | §6.5 |
| `hooks` | mapping | no | §7 |
| `guards` | mapping | no | §7 |
| `memory` | mapping | no | §6.7 |
| `knowledge` | mapping | no | §6.8 |
| `session` | mapping | no | §6.9 |
| `metadata` | mapping | no | §3.1 |
| `evals` | sequence of eval suite references | no | §3.2 |
| `workspace` | mapping | no | §6.6 |
| `secrets` | mapping of secret name to declaration | no | §10.1 |
| `environment` | mapping of name to declaration | no | §10.2 |
| `output` | mapping | no | §5.4 |
| `limits` | mapping | no | §7.5 |

`name` is the agent's stable identifier. `version` versions the agent definition itself and is independent of `spec`.

**Unknown keys are errors.** A top-level key that is not in the table above MUST be rejected unless a declared extension owns it (§8). A key that is not in a nested mapping's definition MUST be rejected wherever the schema closes that mapping, which is everywhere except `params` values, tool `parameters`, `output.schema`, `with:` values and extension blocks, whose contents are defined by their own schemas.

### 3.1 Catalogue metadata

`metadata` lets registries, galleries, IDEs and chat UIs list, search and present an agent without running it. **Metadata never changes behaviour:** a runtime MUST NOT let it change what the agent does, and validators check its shape.

```yaml
metadata:
  title: Support Desk
  owner: { name: Acme Support Tools, url: https://acme.example/support, email: agents@acme.example }
  license: Apache-2.0                     # SPDX expression
  tags: [support, e-commerce, refunds]
  icon: file:./icon.svg                   # contained, hashed, locked; or https://…
  links:
    repository: https://github.com/acme/agents
    docs: https://acme.example/agents/support-desk
  maturity: beta                          # experimental | beta | stable | deprecated
  starter_prompts:
    - id: where-is-my-order
      label: Where is my order?
      prompt: Where is order 123?
    - label: Damaged delivery
      prompt: My order arrived damaged. What can you do?
      params: { store: Acme Outfitters }  # validated against `params`
```

| Key | Type | Meaning |
| --- | --- | --- |
| `title` | localised string, 1–80 characters | The display name. `name` stays the stable id and `description` the one-line summary. |
| `owner` | `{ name, url?, email? }` | Who maintains it. `name` is REQUIRED (1–100 characters), `url` is an `http(s)://` URL. |
| `license` | SPDX license expression | For example `MIT`, `Apache-2.0 OR MIT`, `GPL-2.0-only WITH Classpath-exception-2.0`, `LicenseRef-Acme-Proprietary` (`metadata-license`). |
| `tags` | unique strings `^[a-z0-9][a-z0-9-]{0,31}$`, at most 20 | For search and grouping. |
| `icon` | `file:` reference or `https://` URL | §3.1.1. |
| `links` | mapping of `homepage`, `repository`, `docs`, `support` | `http(s)://` URLs; `support` may also be a `mailto:` URL. |
| `maturity` | `experimental` \| `beta` \| `stable` \| `deprecated` | How settled the agent is. |
| `starter_prompts` | sequence of at most 10 | §3.1.2. |
| `default_locale` | BCP 47 language tag, default `en` | The locale of plain strings, and the one every localised string MUST have (`metadata-locale`). |

A **localised string** is a string, or a mapping from BCP 47 language tags (`en`, `fr`, `pt-BR`) to strings, which MUST include `default_locale`. Only catalogue strings are localised (`title`, a starter prompt's `label` and `prompt`); the agent's prompt is not, and an agent that should answer in the user's language says so in its prompt. A UI picks the user's locale when the map has it, and otherwise `default_locale`.

`maturity: deprecated` is information for people: a runtime MUST NOT refuse a deprecated agent and MAY tell the operator; a validator does not flag it (`agent/v1` has no warnings).

Unknown keys in `metadata` are errors, as everywhere.

#### 3.1.1 Icons

`icon` is either:

- a `file:` reference (§9.5) to a PNG (`.png`, starting with the PNG signature) or an SVG (`.svg`) of at most 256 KiB. It is a reference like any other: contained, hashed and locked (§12.3), so changing the icon changes the lock. An SVG MUST be safe to render: no `<script>`, `<foreignObject>`, `<!DOCTYPE>` or `<!ENTITY>`, no `on…` event attributes, no `javascript:` anywhere, no `@import`, and no reference outside the document (`href`, `xlink:href` and `url(…)` may only point at `#fragments`). A validator reports a bad type, size or unsafe SVG as `metadata-icon`.
- an `https://` URL, for presentation only. Validators and runtimes MUST NOT fetch it; the `file:` form is the reproducible one.

#### 3.1.2 Starter prompts

A starter prompt is an example request a UI can offer as a one-click start: `label` (localised, 1–60 characters), `prompt` (localised, 1–2000 characters), an optional `id` (`^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$`, unique in the list) so UIs and eval cases (`EVALS_SPEC.md` §4) can refer to it, and optional `params`.

- `params` MUST name only the agent's `params` and each value MUST validate against its schema (`metadata-params`). A UI still validates the full set when it starts the agent.
- A UI sends a starter prompt as an **ordinary user turn**: `before_turn` guards and every other guard see it like any input. It never bypasses params validation or guards.

#### 3.1.3 Registries and A2A

A registry MAY copy a part's `metadata` into its index (§9.6.1) so a gallery lists parts without downloading each one. The copy is informative: a client MUST NOT trust it over the part's own content.

A runtime that publishes an agent over A2A maps `metadata` onto the A2A agent card: `title` (default locale, else `name`) → `name`, `description` → `description`, `owner` → `provider` (`organization` from `name`, `url`), `icon` → `iconUrl` (an `https://` icon as is; a `file:` icon at a URL the runtime serves), `links.docs` → `documentationUrl`, `version` → `version`, and one skill named after the agent whose `tags` are `metadata.tags` and whose `examples` are the starter prompts' `prompt`s.

`otel` and `mlops` integrations SHOULD use `owner`, `version` and `tags` as resource attributes.

### 3.2 Evals

`evals` is a non-empty sequence of unique references, each `file:` or of kind `evals`, to eval suites: `evals/v1` documents of example inputs and expected behaviour that `crewcompose eval` runs ([`EVALS_SPEC.md`](EVALS_SPEC.md)). **Runtimes MUST ignore `evals`.** Validators check each reference like any part and the documents it resolves (`evals-invalid`). Eval suites are not part of the agent's lock file (§12.3); they are locked separately in `<base>.evals.lock`.

## 4. Prompt

An agent file MUST contain exactly one of:

- `prompt`: the system prompt, inline.
- `prompt_ref`: a reference (§9) of kind `prompts` or a `file:` reference to the prompt text.

A prompt part is UTF-8 text. When a `prompts://` part is a directory, the runtime reads `prompt.md` inside it. The prompt, inline or referenced, is a template: `{{params.<name>}}` in it is filled from the session's params (§5.2).

## 5. Model

`model` states preferences only. It MUST NOT name a provider, endpoint, deployment or credential, and the schema rejects any key other than these:

| Key | Type | Meaning |
| --- | --- | --- |
| `prefer` | non-empty sequence of unique strings | Model families in order of preference, e.g. `claude-opus`. The runtime maps each to a model it can serve and picks the first it can. |
| `reasoning` | `low` \| `medium` \| `high` \| `xhigh` | Requested reasoning effort. A runtime whose model lacks the level uses the nearest one it has. |
| `min_context` | integer ≥ 1, or string `^[1-9][0-9]*[kKmM]?$` | Smallest acceptable context window in tokens; `k` = ×1,000 and `m` = ×1,000,000. |
| `fallback` | non-empty sequence of fallback rules | What to switch to when the model fails during a session (§5.6). |
| `context` | mapping | What happens when the conversation nears the context window (§5.7). |

A runtime that can satisfy none of the preferences SHOULD refuse to start the agent rather than silently substituting an unrelated model, and MUST make any substitution visible to the operator.

### 5.1 Params

`params` declares typed inputs supplied when the agent is instantiated. Each key is a parameter name (`^[A-Za-z_][A-Za-z0-9_-]*$`) and each value MUST be a valid JSON Schema (draft 2020-12).

```yaml
params:
  repo: { type: string, description: owner/name, pattern: "^[^/]+/[^/]+$" }
  strict: { type: boolean, default: false }
```

The runtime validates supplied values against these schemas before the agent starts; a param that is not supplied takes its `default`, and one with no `default` is required. Params reach the agent file itself in two ways, both worked out once when a session is set up: templates (§5.2) fill text with them, and conditions (§5.3) decide which tools, sub-agents, MCP servers, skills and guards the session has. How they reach tool implementations and handlers otherwise is runtime-defined.

A param whose schema has `contentMediaType` is a **file param**:

```yaml
params:
  policy_document: { type: string, contentMediaType: application/pdf, contentEncoding: base64 }
  photo: { type: string, contentMediaType: "image/*", format: uri }      # a URL
```

`contentMediaType` MUST be a media type or pattern (§5.5); `contentEncoding`, when present, MUST be `base64`, and without it the value is a URL. The runtime MUST check at session start that a base64 value decodes and that a file the host supplies with a media type matches `contentMediaType`.

A file param's content never reaches text. Templates (§5.2), conditions (§5.3), extension appliers and guards see a description of the file in its place: `{ type: file, media_type, size }` (with `name` when the host gave one, and `url` instead of `size` for a URL). So `{{params.policy_document.size}}` and `{ path: params.photo.media_type, equals: image/png }` read the file's size and type, and `{ path: params.policy_document, exists: true }` whether one was given. A hole that names a file param itself (`{{params.policy_document}}`) MUST be rejected (`io`): it would put a file into text. Tool implementations receive the value itself.


### 5.2 Templates

A template is a string with `{{params.<name>}}` holes, the template syntax of `crew/v2` ([`WORKFLOW_SPEC.md`](WORKFLOW_SPEC.md) §9.1) with `params` as its only root:

```yaml
params:
  customer: { type: string }
  tier: { type: string, enum: [free, gold, platinum], default: free }
  budget: { type: number, default: 5 }
prompt: You support {{params.customer}}, a {{params.tier}} customer.
tools:
  refund:
    type: function
    description: Refund up to {{params.budget}} USD.
mcp:
  crm:
    url: https://crm.example.com/mcp
    headers: { X-Tier: "{{params.tier}}", Authorization: "Bearer ${secret:CRM_TOKEN}" }
guards:
  before_tool_call:
    - handler: cost-budget
      with: { max_usd: "{{params.budget}}" }   # stays a number
```

Templates are filled in exactly these places: the prompt (`prompt`, or the text a `prompt_ref` resolves to), each tool's `description`, each remote MCP server's `headers` values, and the strings anywhere inside a hook's or guard's `with:`. Everywhere else, `{{` is plain text.

- A hole is a dotted path that starts at `params`: `{{params.tier}}`, `{{params.address.city}}`, `{{params.tags.0}}`. It only reads a value; there are no expressions, filters or calls. A path ending in `?` (`{{params.address.zip?}}`) reads as empty when it holds nothing.
- A `{{ }}` whose path does not start at `params` is not a hole and is kept as written, so prompts can show braces.
- The second segment MUST name a declared param, or the file fails to load (`unknown-param`). Because every declared param has a value in a session (supplied, or its `default`), a hole that names one always fills; a deeper path that holds nothing, without `?`, fails the session with a params error.
- A string that is exactly one hole keeps the value's own type, so `with: { max_usd: "{{params.budget}}" }` passes a number. In a longer string, text is as is, nothing is empty, and objects and lists are JSON.
- A `with:` that holds a template is checked against its handler's schema (§7.2) after it is filled, when the session is set up.
- A param value MUST NOT supply a `${secret:NAME}` placeholder to an MCP header: placeholders are filled after templates, and only the agent file may name a secret (§10). A runtime refuses the session instead.

### 5.3 Conditions

A `when:` condition makes an entry part of a session only when it holds over that session's params. It may be set on a tool (§6.1, including an agent tool and a `use` entry, whose condition applies to every tool of the set), an MCP server (§6.4), a skill (§6.5) and a guard entry marked `optional: true` (§7.2):

```yaml
params:
  tier: { type: string, enum: [free, gold, platinum], default: free }
  region: { type: string, default: eu }
tools:
  refund:
    type: function
    description: Refund an order.
    when: "params.tier in ['gold', 'platinum']"
skills:
  - skills://acme/support-basics@1
  - { ref: skills://acme/priority-desk@2, when: "params.tier != 'free'" }
mcp:
  eu_crm:
    url: https://eu.crm.example.com/mcp
    when: { all: ["params.region == 'eu'", { path: params.tier, not_in: [free] }] }
guards:
  before_tool_call:
    - handler: ask-on
      match: { tool: refund }
      when: "params.tier == 'gold'"
      optional: true
```

A condition is the `crew/v2` condition subset ([`WORKFLOW_SPEC.md`](WORKFLOW_SPEC.md) §9.2) over paths that start at `params`, written in one of two ways:

- **A string**: one comparison, `<path> == <value>`, `<path> != <value>`, `<path> in [<values>]` or `<path> not in [<values>]`, where a value is a quoted string (`'gold'` or `"gold"`), a number, `true`, `false` or `null`. Nothing else is accepted: there are no `and`, `or`, parentheses or calls.
- **A mapping**: `{ path, equals }`, `{ path, in: [...] }`, `{ path, not_in: [...] }`, `{ path, exists: true|false }`, `{ all: [...] }`, `{ any: [...] }` or `{ not: <condition> }`. The conditions inside `all`, `any` and `not` may themselves be strings.

Values compare as JSON: objects and lists structurally, numbers by value, and `true` is not `1`. A path that holds nothing equals nothing and is in no list.

Conditions are decided once, when a session is set up, after its params are validated and defaults applied. An entry whose condition does not hold is not part of that session at all: the harness is not given it, the model never sees it, and calling it is calling a tool that does not exist. Every entry, held or not, is still validated, resolved and recorded in the lock file (§12.3), and a runtime still binds every function tool's implementation when the agent is bound; `when:` changes what a session sees, not what the agent file is.

A guard constrains the agent, so `when:` never removes one by accident: a guard entry with `when:` MUST also say `optional: true`, or the file fails to load (`required-guard`). A guard without `when:` is always part of the session. Hooks cannot block and take no `when:`.

### 5.4 Output

`output` declares the shape of the agent's answers: typed JSON that matches a JSON Schema (`kind: json`), or a UI component tree from the component library the `ui@1` extension declares (`kind: ui`, §8.4). The runtime has the model produce it, validates it, asks again or fails the turn when it does not validate, and returns it as a typed value next to the text.

```yaml
output:
  kind: json                                # json (default) or ui
  schema_ref: file:./schemas/review.json    # or schema: (inline); exactly one for kind json
  text: /summary                            # optional: the string field used as the answer's text
  require: true                             # default true; false lets the model answer in plain text
  on_invalid: { retries: 2 }                # default 1; then the turn fails with output-invalid
```

| Key | Type | Meaning |
| --- | --- | --- |
| `kind` | `json` \| `ui` | Default `json`. `ui` requires the `ui@1` extension to be declared (`output-kind`). |
| `schema` | JSON Schema (draft 2020-12) | `kind: json` only: the answer's schema, inline. |
| `schema_ref` | reference of kind `schemas`, or `file:` | `kind: json` only: the answer's schema, by reference (§9). A schema part is a JSON or YAML document, or a directory holding `schema.json` (or `schema.yaml`); it is resolved, hashed and locked like any part. |
| `text` | JSON Pointer | `kind: json` only: the string field whose value is the answer's text (transcript, hosts that show text). Without it, the text is the model's own text, or else the value as JSON. |
| `require` | boolean | Default `true`: every answer carries the output. `false` lets the model answer in plain text when it has nothing typed to give; a value it does give is still validated. |
| `on_invalid.retries` | integer 0–10 | Default 1. How many times the model is asked again, with the validation errors, before the turn fails. |

For `kind: json` exactly one of `schema` and `schema_ref` MUST be given, and the schema MUST compile (`output-schema`). For `kind: ui`, `schema`, `schema_ref` and `text` MUST NOT be given (`output-kind`): the tree's schema is the library's.

Rules for runtimes:

- **Every answer.** The declared output applies to every response of the agent: each turn's answer is validated. An interactive agent whose answers are not always typed says `require: false`.
- **Producing it.** A runtime uses its harness's native structured output where it has one. Otherwise it emulates it: it gives the model a generated tool named `respond` whose parameters are the schema (the value under a `value` parameter when the schema does not describe an object) and tells the model to answer by calling it. An emulated `respond` call is a tool call like any other, so `before_tool_call` and `after_tool_call` guards see it. A runtime MUST NOT silently drop a declared output: if it can neither produce it natively nor emulate it, it MUST refuse to load the agent. A member run as a harness's own native sub-agent (crew/v1 `native_subagents`) always produces its declared output through the emulated `respond` tool, whatever the adapter declares: the native-sub-agent interception point carries only text back, with no channel for a native structured value (CREW_SPEC.md §12).
- **Validation.** The runtime validates every answer against the schema itself, even when the harness or provider claims a strict mode. An answer that does not validate, or that is missing while `require` is true, is sent back to the model with the errors, up to `on_invalid.retries` times. When it still does not validate, the turn fails with the code `output-invalid`: nothing of the answer is delivered, and `before_response` does not run. A runtime MUST NOT hand over unvalidated output as if it were valid.
- **What a turn returns.** A valid answer carries `text` and `output` (the validated value; for `kind: ui` the tree), and for `kind: ui` a `ui` event (§8.4). `before_response` guards see `output` (and `ui`) next to `response`, so they check the typed value before the user does.
- **Sub-agents and remote agents.** A sub-agent that declares an output gives its validated value to the parent as its tool result, as JSON. A remote agent's structured result (an A2A `DataPart`, or a JSON `output` that is not a string from an `http` remote) is its output.
- **Portability.** The schema is plain JSON Schema draft 2020-12. Providers' strict modes accept different subsets; a runtime whose native mode cannot take a schema emulates instead. `agent/v1` has no warnings, so a validator does not flag keywords a provider might not accept.

### 5.5 Input and output (`io`)

`io` declares the **modalities** a session accepts from the user and produces in its responses. A message is a sequence of **message parts** (§1), each text or a file part with a media type; `io` says which files may appear.

```yaml
io:
  input:
    text: true
    image: { types: [image/png, image/jpeg], max_bytes: 10mb, max_parts: 5 }
    audio: { types: [audio/*] }
  output:
    text: true
    audio: { types: [audio/mpeg] }
```

`io.input` and `io.output` each take `text` (a boolean, default `true`) and any of the modalities `image`, `audio`, `video` and `file`. A modality is `true` (any media type of that modality), `false` or absent (not carried), or a mapping:

| Key | Meaning |
| --- | --- |
| `types` | Media type patterns accepted: `type/subtype` or `type/*`, lowercase. |
| `max_bytes` | Largest part, in bytes: an integer, or a number with `b`, `kb`, `mb` or `gb` (decimal: `1kb` = 1,000 bytes). |
| `max_parts` | Most parts of this modality in one message: a turn's input, a response, or one tool result. |

A file part's modality comes from its media type: `image/*` is `image`, `audio/*` is `audio`, `video/*` is `video`, and anything else is `file`. An `image`, `audio` or `video` pattern MUST name that top-level type, and a `file` pattern MUST NOT name one of them. An absent `io` means text in and text out, which is how an agent without `io` has always behaved; an absent `io.input` or `io.output` means text only in that direction.

The agent file declares modalities only. Media content arrives at run time, never in the agent file, its lock file or its prompt. A runtime:

- MUST refuse to load an agent whose `io` names a modality the harness cannot carry in that direction, rather than drop, describe or transcribe the media. Emulating a modality (for example speech-to-text in front of a text-only model) is a tool's job, not the harness's.
- MUST refuse, before the harness sees it, a turn with a part outside `io.input` (a modality it does not accept, a media type no pattern matches, a part over `max_bytes` or more parts than `max_parts`), and MUST NOT deliver a response with a part outside `io.output`.
- MUST check each file part of a tool result against `io.input`, since the model reads tool results, and tell the model when a part is refused.
- MUST NOT fetch a URL part unless the host allows it, and only after the `before_turn` guards have seen the URL. Hosts MAY enforce stricter limits than the agent file's.

Hooks and guards see a file part as its media type, size, name and URL; they do not see its bytes. Events that carry file parts (`before_turn`, `before_response`, `before_tool_call` with file arguments, `after_tool_call`) list them in their data, and `match: { media: … }` narrows an entry to them (§7.3).

A function tool's `parameters` declare file arguments the same way as file params: a property with `contentMediaType` and `contentEncoding: base64`. A tool implementation MAY return message parts instead of text.

### 5.6 Fallback

`prefer` picks a model when the agent loads. `fallback` says what to do when that model fails *during* a session. It is an ordered list of rules:

```yaml
model:
  prefer: [claude-opus, gpt-5]
  min_context: 200k
  fallback:                              # the first rule whose `on` holds the error class applies
    - on: [unavailable, overloaded, rate_limited]
      to: [claude-sonnet]                # families, as in `prefer`
      after: 2                           # retries of the current model before switching
    - on: [context_exceeded]
      to: [gemini-pro]
      min_context: 1m
    - on: [refused]
      to: []                             # explicit: never switch on a refusal; the turn fails
```

| Key | Type | Meaning |
| --- | --- | --- |
| `on` | REQUIRED, non-empty sequence of unique error classes | The failures the rule handles. |
| `to` | REQUIRED, sequence of unique families (may be empty) | Families to switch to, in order. Empty means the turn fails without a switch. |
| `after` | integer ≥ 0, default 0 | How many times the current model is retried before switching. |
| `reasoning`, `min_context` | as in §5 | Replace the agent's own for the candidates of this rule. |

**Error classes.** Adapters map their provider's errors onto this fixed vocabulary; the runtime, not the adapter, decides what happens next. An error outside it is not eligible for fallback and fails the turn.

| Class | Meaning |
| --- | --- |
| `unavailable` | The model or its provider is down or unknown to the provider. |
| `overloaded` | The provider is temporarily over capacity. |
| `rate_limited` | The provider refused the call for rate or quota reasons. |
| `context_exceeded` | The request is larger than the model's context window. |
| `refused` | The model declined to answer (a safety refusal). |
| `timeout` | The model call did not answer in time. |
| `invalid_output` | The model's answer could not be used (malformed tool call, output that does not parse). |

**Semantics.** When a model call fails with an error class, the runtime finds the first rule whose `on` contains it. With no rule, the turn fails. Otherwise it retries the current model up to `after` times; then it tries the families of `to` in order, skipping a family it cannot serve, the family already in use, one it already switched away from in this turn, and one that cannot carry what the agent declared: its tools, its `reasoning` (as §5 maps it) and its `min_context` (the rule's, else the agent's). The first family left is the new model. If none is left, the turn fails with the original error. A family appears at most once per turn, so switches are bounded and fallback never loops.

- A switch lasts for the rest of the session; later turns do not go back to `prefer`.
- Fallback candidates are resolved at load time like `prefer`. A rule with a non-empty `to` of which the runtime can serve no family makes the agent fail to load; a family it cannot serve inside a rule that has others is skipped, and the runtime SHOULD tell the operator.
- **Every switch is visible.** Before switching, the runtime fires `on_model_switch` (§7.1) with `{ from, to, reason }`, where `reason` is the error class. A guard's `deny` means no switch and the turn fails with the original error. Each switch is recorded on the turn's result and the session (`from`, `to`, `reason`), and each turn's result names the family that answered it.
- Retries, fallback calls and summariser calls (§5.7) count against the agent's limits (§7.5); counters are never reset by a switch, and a `context_exceeded` switch is not a limit trip.

### 5.7 Context

`context` is the agent's policy for a conversation that nears the active model's context window:

```yaml
model:
  context:
    strategy: compact                    # compact | truncate | fail
    at: 80%                              # of the active model's window, or a token count (e.g. 150k)
    keep:
      first_turns: 1                     # the task statement
      last_turns: 6
      tools: [lookup_order]              # results of these tools are kept verbatim
    summarizer: { prefer: [claude-haiku] }   # or { handler: summarise, with: {...} }
    max_compactions: 5                   # then fail (bounds the loop)
```

| Key | Type | Meaning |
| --- | --- | --- |
| `strategy` | REQUIRED: `compact`, `truncate` or `fail` | What happens at the threshold. |
| `at` | percentage `^(100\|[1-9][0-9]?)%$`, or a token count as `min_context` | When the policy applies: the tokens the next model call would send reach this share of the active model's window, or this many tokens. Default `80%`. |
| `keep.first_turns` | integer ≥ 0, default 1 | The first user turns (with their answers) never compacted or dropped. |
| `keep.last_turns` | integer ≥ 0, default 2 | The most recent turns never compacted or dropped. |
| `keep.tools` | sequence of tool names | Results of these tools are kept verbatim wherever they appear. |
| `summarizer` | `{ prefer: [families] }` or `{ handler: <name>, with: {...} }` | `compact` only. Who writes the summary: a model chosen like `prefer` (default: the active model), or a summariser the runtime registers by name, bound at load time like a function tool. |
| `max_compactions` | integer ≥ 1 | `compact` only. Compactions allowed per session; past it the policy acts as `fail`. |

The system prompt and the skills are always kept. The strategies:

- `fail`: the model call fails with the error class `context_exceeded`, so a fallback rule (§5.6) may switch to a model with a larger window.
- `truncate`: every turn that is not kept is dropped from what the model sees, oldest first, and replaced with one marker item that says how many items were dropped.
- `compact`: the turns that are not kept are summarised, and the summary replaces them as one item of kind `summary` in the transcript, never as a made-up user message. Before it, `before_compaction` (§7.1) sees the items to be summarised; a `deny` makes the policy act as `fail`. After it, `after_compaction` sees the summary before it replaces anything; a `deny` discards the summary and the policy acts as `fail`.

Content kept by `keep` is never summarised or dropped, and compaction never bypasses guards. The summary or marker takes the place of the first item it replaces; content `keep` protects inside that range keeps its original order, so it appears after the summary or marker, not spliced out of it. A summariser's model calls count against the agent's limits (§7.5).

An adapter declares whether it can switch models mid-session (`model.fallback`) and whether it can apply a context policy (`model.context`): `native`, `emulated` or `unsupported`. A harness that manages its context on its own MUST map the declared policy, or be marked `unsupported`; an agent that declares a policy its harness cannot honour MUST be refused at load time.

## 6. Tools, MCP servers, skills, memory and knowledge

### 6.1 Tools

`tools` is a mapping from tool name (`^[A-Za-z_][A-Za-z0-9_-]*$`) to a tool entry. Each entry is exactly one of the forms below.

**Function tool**: implemented by the runtime or its client.

```yaml
search_docs:
  type: function
  description: Search internal docs.        # REQUIRED
  parameters:                               # JSON Schema of the arguments
    type: object
    properties: { q: { type: string } }
    required: [q]
```

`description` is REQUIRED and non-empty, because it is what the model sees. `parameters`, if present, MUST be a valid JSON Schema. The agent file says nothing about how the function is implemented: no import paths, endpoints or code. The runtime binds the name to an implementation and MUST fail to load the agent if it cannot.

**Agent tool**: a sub-agent the model can call as a tool.

```yaml
run_tests:
  type: agent
  description: Runs the test suite and summarises failures.
  ref: file:./agents/test-runner.yaml       # REQUIRED; a file: reference in v1
```

`ref` names another agent file. The sub-agent is a complete, independent agent: nothing is inherited from the parent and nothing flows back except through the tool call. In `agent/v1` `ref` MUST be a `file:` reference; a registry kind for agents is reserved for a later minor version.

**Remote agent tool**: an agent someone else runs, called as a tool.

```yaml
research:
  type: agent
  description: Deep research on a topic; returns a cited brief.   # REQUIRED with remote
  remote:
    protocol: a2a                                                 # a2a, mcp or http
    card: https://agents.example.com/research/.well-known/agent-card.json
    auth: { bearer: "${secret:RESEARCH_TOKEN}" }
    timeout: 5m
```

Any tool entry, including a `use` entry, MAY have `when:` (§5.3); its `description` is a template (§5.2).

An agent tool has exactly one of `ref` and `remote`. `remote` takes the forms `crew/v1` defines for remote agents ([`CREW_SPEC.md`](CREW_SPEC.md) §5): `a2a` with the agent card's `card` URL, `mcp` with a Streamable HTTP `url` and the `tool` that runs the agent, or `http` with a `url` that takes a JSON `input` and answers an `output`; each MAY have `auth.bearer`, `headers` and a `timeout` duration. Each call is a fresh conversation with the remote agent: the model's `prompt` argument is sent and the remote agent's answer is the result. The remote agent's prompt, tools and guards are its owner's; the agent's own `before_tool_call` and `after_tool_call` guards apply to the call as to any tool. A remote endpoint is not a part, so it is not locked.

**Tool set**: pulls in a shared set of tools whole.

```yaml
git:
  use: toolsets://acme/git-readonly@1
```

A `use` entry MUST NOT have other keys than `when:` (§5.3), which applies to every tool of the set. Its name (`git` above) only identifies the entry; the tools it adds keep the names the set gives them. A tool name that appears both in the agent and in a set, or in two sets, MUST be rejected by the runtime when it expands the sets.

### 6.2 Tool set parts

A tool set part is a YAML document (`toolset.yaml` in a directory part):

```yaml
spec: toolset/v1
tools:            # same shape as an agent's `tools`
  git_log: { type: function, description: Show history. }
```

A tool set MUST NOT contain `use` entries (sets do not nest) or `agent` tools whose `ref` leaves the set. A set declares no params, so its tools carry no templates or `when:`; put `when:` on the agent's `use` entry instead (§5.3).

### 6.3 Guard set parts

A guard set part is a YAML document (`guardset.yaml` in a directory part):

```yaml
spec: guardset/v1
guards:           # same shape as an agent's `guards`, without `use` entries
  before_tool_call:
    - handler: ask-on
      match: { tool: "shell.*" }
```

A set declares no params, so its entries carry no `when:` or `optional:`; put them on the agent's `use` entry instead (§5.3).

### 6.4 MCP

`mcp` is a mapping from server name (`^[A-Za-z_][A-Za-z0-9_-]*$`) to one of three server forms. MCP servers are connections, not tools, so they live in their own block; the tools a server publishes become available to the agent.

```yaml
mcp:
  github:                                    # remote (Streamable HTTP)
    url: https://mcp.example.com/github
    headers: { Authorization: "Bearer ${secret:GITHUB_TOKEN}" }
    tools: [search_issues, get_pull_request]
  local_fs:                                  # local (stdio)
    command: npx
    args: [-y, "@acme/fs-mcp"]
    env: { LOG_LEVEL: warn }
  analytics:                                 # registered definition
    ref: mcp://acme/postgres@3
    tools: [query]
```

| Form | Keys |
| --- | --- |
| remote | `url` (REQUIRED, `http://` or `https://`), `headers` (string map), `tools` |
| local | `command` (REQUIRED), `args` (string sequence), `env` (string map), `tools` |
| registered | `ref` (REQUIRED, kind `mcp` or `file:`), `tools` |

Every form MAY also have `when:` (§5.3), and a remote server's `headers` values are templates (§5.2). A server entry MUST match exactly one form; mixing keys of two forms is an error. `tools`, when present, is an allow-list: the runtime MUST expose only the listed tools of that server, and MUST fail to load the agent if a listed tool does not exist on the server.

Credentials in `headers` and `env` MUST be written as secret placeholders (§10); non-secret host values MAY be written as `${env:NAME}` placeholders (§10.2). A local server starts in the agent's workspace `cwd` when it declares a workspace (§6.6).

An MCP server part is a YAML document (`server.yaml` in a directory part):

```yaml
spec: mcp/v1
server:           # a remote or local server entry, without `ref` or `tools`
  command: npx
  args: [-y, "@acme/postgres-mcp@3"]
  env: { DATABASE_URL: "${secret:DATABASE_URL}" }
```

### 6.5 Skills

`skills` is a sequence of references of kind `skills` or `file:` references, each naming one skill. An item MAY instead be `{ ref, when }`, a skill that is part of a session only when its condition holds (§5.3).

```yaml
skills:
  - skills://skillhub/code-review@1.4
  - skills://skillhub/brainstorming
  - file:./skills/house-style
```

A skill part is a directory. Its contents are defined by the skill registry (for example a `SKILL.md` with front matter); `agent/v1` only references skills and does not define their format.

### 6.6 Workspace

```yaml
workspace:
  cwd: ./                                          # relative to the root the host provides
  read: ["**"]                                     # default ["**"]
  write: ["src/**", "tests/**", package.json]      # default []: read-only
  deny: [".git/**", "**/.env", "**/*.pem"]         # wins over read and write
  network:
    allow: [api.github.com, "*.npmjs.org", "registry.npmjs.org:443"]   # default []: no egress
  enforce: required                                # default; or best_effort
```

`workspace` states where the agent works and what it may touch. The agent *declares* the boundary; the runtime enforces it, with the host's sandbox where the harness has one and with a guard on every tool call where it does not. The mechanism stays the runtime's (Appendix A); the requirement becomes checkable and portable. A file without `workspace` is unbounded, as every file was before this block existed.

**Root and `cwd`.** The host provides the root (a worktree, a temporary directory, a mounted volume); the file never names it. `cwd` (default `./`) is relative to the root and follows the `file:` rules of §9.5: `/`-separated, not absolute, not starting with `~` or a drive letter, and after normalisation inside the root (it may be the root itself). Symbolic links are resolved before any check, so a link cannot lead out of the root. A bad `cwd` is an error (`workspace-escape`).

**Path globs.** `read`, `write` and `deny` are path globs relative to the root. They are `/`-separated; `*` matches any run of characters within one segment and `?` one character within a segment; `**`, which MUST be a whole segment, matches zero or more segments, so `src/**` matches `src` and everything below it. There are no character classes, and dot files are not special. A glob that is absolute, starts with `~` or a drive letter, contains `\`, has an empty, `.` or `..` segment, or uses `**` inside a segment is an error (`workspace-glob`). These are not the name globs of §7.3, whose `*` crosses `/`.

**Access.** A path is resolved against `cwd` and its symbolic links, then: a path outside the root is denied; a path any `deny` glob matches is denied; a write needs a `write` glob; a read needs a `read` or a `write` glob.

**Network.** `network.allow` lists the hosts the agent may reach. Each entry is a DNS name, optionally prefixed with `*.` (any subdomain, not the name itself), an IPv4 address or a bracketed IPv6 address, with an optional `:port` compared with the URL's port or its scheme's default. IP ranges are not supported. Anything that is not an `http`, `https`, `ws` or `wss` URL is not a host the list can allow. The list governs the agent's tool calls, its remote MCP servers and remote agent tools, and the traffic of its local MCP servers where the host can bound it; the runtime's own model traffic is not governed. A runtime that follows redirects MUST check every hop. A remote MCP server or remote agent whose endpoint the list leaves out is an error (`workspace-egress`).

**Path and URL arguments.** The runtime knows which tool arguments are paths and URLs. For a function tool they are its top-level string properties (or arrays of strings) with `format: path` (read; with `x-access: write`, a write) or `format: uri`. For a harness's built-in tools the adapter describes them. A tool that reaches files or the network in ways its arguments do not show, such as a shell, cannot be checked by a guard. A `crew/v2` command exposed as a member's or template's tool follows the same rule on its `params` ([`WORKFLOW_SPEC.md`](WORKFLOW_SPEC.md) §6).

**Enforcement.** Adapters declare two capability rows, `workspace.fs` and `workspace.network`: `native` (the host's sandbox), `emulated` (a runtime guard checks every tool call's path and URL arguments) or `unsupported`. With `enforce: required`, the default, a runtime MUST refuse to load an agent whose boundary it cannot enforce, naming each part: a row that is `unsupported`, and a local MCP server when the boundary is only emulated (a guard on tool calls cannot see what a server process does on its own). At call time an emulated guard denies a built-in tool it cannot check. With `enforce: best_effort` the runtime runs the agent and MUST report to the operator each part it does not enforce. A runtime MUST NOT treat `workspace` as advisory without saying so.

**Denials are guard denials.** The workspace check is a runtime guard layer (§7.4): it runs on `before_tool_call` before the agent's own guards, its `deny` is final and the model is told why, and hooks see the denial. The event carries the call's paths and hosts, so the agent's own guards can narrow further with the `path`, `access` and `host` match keys (§7.3), for example asking before any write under `migrations/**`.

**Sub-agents and crews.** A sub-agent (`type: agent` with `ref`) works under its parent's root, and its effective boundary is the intersection of its own `workspace` and its parent's: it never reaches further than its parent. A crew member's effective boundary is the intersection of its agent's `workspace` and the crew's `overrides.workspace` ([`CREW_SPEC.md`](CREW_SPEC.md) §4), so a crew can narrow a member but never widen it. `cwd` is not part of that intersection: it is the working directory, picked by who grants it, not a permission boundary. A crew or parent's override wins over the member's own declared `cwd` only when the override writes one; absent that, a sub-agent keeps its own declared `cwd`, or, if it declares none, its parent's effective `cwd`. The `enforce: best_effort` reporting duty above applies to a crew's `overrides.workspace` too: the crew reports every member's and template's own unenforced parts and its override's, never silently as advisory.

`read` and `write` bound what the agent touches through tools, not the parts the runtime loads for it (prompts, skills), which §9 governs. Secret files are kept out of reach with `deny` globs; secrets themselves are §10's.

### 6.7 Memory

`memory` declares the agent's long-term memories: facts it keeps across sessions, such as a user's preferences. Each is a mapping from a memory name (`^[a-z][a-z0-9_]{0,47}$`) to an entry, and each is bound by name to a *memory provider* the runtime registers (mem0, Docket, a database, a file), exactly as handlers are bound. The file states the memory's scope, how it is read and written and how long it is kept; it never names an endpoint, a connection string or a credential.

```yaml
memory:
  customer:
    provider: mem0                 # a memory provider the runtime registers, by name
    description: What we know about this customer.
    scope: user                    # user | agent | crew | tenant | session
    read: auto                     # auto | tool               (default tool)
    write: tool                    # tool | auto | none        (default none)
    retention: 180d                # h or d
    top_k: 5                       # 1–50                      (default 5)
    with: { collection: support-desk }   # provider settings, checked against the provider's schema
```

| Key | Meaning |
| --- | --- |
| `provider` | REQUIRED. A provider name, `^[a-z0-9][a-z0-9._-]*$`. A provider the runtime has not registered for memory MUST make the agent fail to load. |
| `scope` | REQUIRED. Whose memory it is (below). |
| `read` | `auto`: before each turn the runtime recalls the memories most relevant to the input into the turn (§6.7.2). `tool`: the model calls `recall_<name>`. |
| `write` | `tool`: the model calls `remember_<name>`. `auto`: after each turn the provider extracts the facts worth keeping. `none`: never written. |
| `retention` | How long an item is kept, counted from when it was stored. |
| `top_k` | At most this many items per recall. |
| `description` | Shown to the model in the generated tools. |
| `with` | Provider settings. A provider MAY publish a JSON Schema for them (§12.2); `with` (or `{}`) MUST then validate. `with` MUST NOT name an endpoint, host or connection string: the runtime binds the provider. Credentials in `with`, at any depth, MUST be secret placeholders (§10). Templates are not filled here (§5.2): a memory's identity comes from the runtime, never from params. |

A memory provider MAY be implemented over an MCP server the runtime runs; the agent file still names the provider, so scope, retention and guards apply the same way.

#### 6.7.1 Scopes

The runtime binds each scope to an identity it supplies when a session starts; identities never come from the agent file or its params.

| Scope | Bound to |
| --- | --- |
| `user` | The user the session runs for. |
| `tenant` | The organisation or account the session runs for. |
| `crew` | One crew run (`crew/v1`) or one workflow instance (`crew/v2`): shared by the crew's members for that run. |
| `agent` | The agent itself: shared by every session of the agent. |
| `session` | One session. |

A memory MUST NOT be read or written outside its scope. A runtime MUST refuse to start a session whose memories need an identity it was not given (for example a `user` memory with no user), and MUST NOT deliver an item a provider returns from any other scope: such a recall fails, as a failed guard does.

#### 6.7.2 Reading and writing

With `read: tool` the runtime gives the model `recall_<name>` with parameters `query` (string, REQUIRED) and `limit` (integer, 1 to `top_k`). With `write: tool` it gives `remember_<name>` with parameter `text` (string, REQUIRED). Knowledge sources add `search_<name>` (§6.8). These names MUST NOT collide with the agent's tools; a collision is an error. Generated tools are tools: `before_tool_call` and `after_tool_call` apply to them as to any tool.

`read: auto` memories (and `search: auto` knowledge sources) are recalled before the model sees each turn, with the turn's input as the query, after `before_turn` has allowed it. What is recalled is delivered **with the turn's input, never in the system prompt**, one section per source naming it (`memory:<name>` or `knowledge:<name>`), memories first and then knowledge, each in written order, each capped at `top_k` items. Recalled text therefore never gains the authority of the prompt, and the prompt and skills stay unchanged from turn to turn.

`write: auto` asks the provider, after a turn whose response was delivered, for the facts worth keeping from it. Each fact is written separately, through `before_memory_write`, so automatic extraction is never invisible to guards. When `before_memory_write` denies such a fact, it is not stored and the model is told with the next turn's input, once: ahead of the input and of any recalled sections, a section `<memory-write-denied source="memory:<name>">` lists each refused fact as `- <fact>: <reason>`. A provider that cannot extract cannot back `write: auto`, and the agent MUST fail to load.

#### 6.7.3 Retention and deletion

`retention` is enforced: a runtime MUST NOT recall an item older than the memory's retention, and SHOULD have the provider delete it. A memory without `retention` is kept until it is deleted. A runtime SHOULD let a person see what an agent's memories hold for them and delete it ("forget me"): a delete of every item of one identity's scope. How it offers that is runtime-defined.

Showing a person what an agent's memories hold for them is itself a recall: it MUST run `after_recall` once per memory, as any other recall does, with the memory's stored items and no `query`; a guard's `deny` withholds that memory's items from what the person is shown, the same as a denied `recall_<name>` call. Deleting what they asked to forget is not a recall or a write: it fires `on_memory_forget` (data: `scope`, `ids` — `"all"` or the deleted items' ids — and `count`) so hooks (an audit log, say) see it, but no guard may block or alter a deletion the person asked for. `on_memory_forget` MUST NOT be given a `guards:` entry; a validator MUST reject one rather than silently ignore it.

### 6.8 Knowledge

`knowledge` declares what the agent may search. Each entry, named like a memory, is exactly one of:

- a **part**: `use:` a `knowledge://` or `file:` reference to a document bundle, hashed and locked like any part (§9, §12.3). The same part hash gives the same documents.
- a **live store**: `provider:` a knowledge provider the runtime registers, with `with:` settings. It is searched, not locked: its answers can change at any time, and the lock file records it as live.

```yaml
knowledge:
  policies:
    use: knowledge://acme/refund-policies@3
    search: tool                  # tool | auto   (default tool): search_policies(query, limit)
  handbook:
    provider: docket
    with: { space: support-handbook }
    search: auto                  # the top results are recalled into each turn (§6.7.2)
    top_k: 5
```

`description`, `search` and `top_k` apply to both forms. A knowledge part is a directory with a `knowledge.yaml` manifest ([`schema/knowledge.schema.json`](schema/knowledge.schema.json)), or a single file, which is one document:

```yaml
spec: knowledge/v1
description: Refund and returns policies.
documents: ["policies/**/*.md"]    # globs of the part's files that are documents
```

In `documents`, `**` matches any run of directories, `*` and `?` match within one path segment. The documents are the matching files other than `knowledge.yaml`, in path order. How the runtime indexes them (lexical search, embeddings) is its own choice; a part carries documents, not embeddings, so it does not depend on one embedding model.

### 6.9 Session

`session` states what the agent asks of session persistence. The runtime keeps sessions in a *session store* it chooses; the file never names one.

```yaml
session:
  durable: true        # the runtime must keep sessions in a durable store, or refuse to load the agent
  retention: 30d       # advisory: how long the runtime keeps a session
```

A runtime whose session store does not survive a restart MUST refuse to load an agent with `durable: true`, rather than silently keep its sessions in memory. `retention` is advisory: it is recorded with each session, and a runtime MAY delete a session once it has passed. Crew files carry the same block for their members (`CREW_SPEC.md`). How a runtime stores and resumes sessions is described in §6.9.1, which is informative.

#### 6.9.1 Sessions in the reference runtimes (informative)

The reference adapters define one `SessionStore` interface in TypeScript and Python (`create`, `appendTurn`, `load`, `list`, `delete`, and a `durable` flag, like the `crew/v2` workflow `StateStore`), and ship a memory store (the default, not durable) and a file store (`<dir>/<agent>/<id>.jsonl`), which reserves each session id across agents in `<dir>/@ids/<id>`. Other backends are separate packages implementing the interface; the conformance suite exported with the adapters runs against any store.

- A session record holds the agent's name, a generation token `create` assigns (distinct from any earlier session the same id held), the agent file's hash and the lock's hash, the params, the identity and the times. Each finished turn is appended in order, with the session's generation, with its input, its response, its tool calls and results and every guard verdict; streamed deltas are not stored. Appending is idempotent by turn index: re-appending a stored turn is a retry when its JSON value is the same, object members in any order. Appending with a generation that no longer matches the session stored under the id (it was deleted and a new one created with the same id) is refused as `not-found`, so a turn in flight when that happens cannot land on the new session.
- `costUsd` is recorded whenever the harness reported a cost, including for a turn whose response `before_response` withheld.
- Filled `${secret:NAME}` values never reach the store: they are written as their placeholders, and a host can redact further before each write.
- Resuming a session replays its delivered turns into a new harness session (or, for a harness that cannot be seeded with messages, into the prompt). A session is not resumed when it ended (an `after_turn` guard denied), when it belongs to another agent, or when the agent file or lock changed since it started, unless the host explicitly allows the change.
- `on_session_start` and `on_session_end` carry `resumed: true|false`.
- Delete is a hard delete; audit belongs to the runtime's own logs.

## 7. Hooks and guards

Hooks and guards attach handlers to the same set of events but do different jobs:

- A **hook** observes or enriches an event. It cannot block anything. If a hook fails, the runtime records the failure and carries on.
- A **guard** returns a verdict: `allow`, `deny` or `ask`. Guards are how an agent file constrains what the agent may do.

### 7.1 Events

| Event | When | Effect of a guard's `deny` |
| --- | --- | --- |
| `on_session_start` | A session is about to start. | The session does not start. |
| `before_turn` | A user turn is about to be processed. | The turn is not processed. |
| `after_turn` | A turn has finished. | No further turns run; the session ends. |
| `before_tool_call` | The model has asked for a tool call (function, agent, tool set or MCP tool). | The call does not run; the model is told it was denied. |
| `after_tool_call` | A tool call has returned. | The result is withheld from the model; it is told the result was denied. |
| `before_response` | A response is about to be delivered to the user. | The response is not delivered. |
| `on_session_end` | The session has ended. | The session is recorded as ended by a denial. |
| `before_memory_write` | A fact is about to be written to a memory (`remember_<name>`, or each fact of `write: auto`). | The fact is not stored; the model is told the write was denied. |
| `after_recall` | Items were recalled from a memory, or found in a knowledge source (by a generated tool, automatically, or by an administrative `memories()`/"what do you know about me" call). | Nothing recalled is delivered; a tool's caller (or the administrative call) is told it was withheld. |
| `on_memory_forget` | Memory items were deleted because a person asked to be forgotten. | None: `on_memory_forget` is hooks-only; a runtime MUST reject a `guards:` entry on it. |
| `on_limit` | A limit (§7.5) is about to end a turn or the session, or refuse a tool call. | The limit applies. Without a guard on `on_limit` it always applies; when every guard allows, it is extended (§7.5). |
| `on_model_switch` | The runtime is about to switch models (§5.6). | No switch; the turn fails with the original error. |
| `before_compaction` | Turns are about to be summarised (§5.7). | No compaction; the context policy acts as `fail`. |
| `after_compaction` | A summary is about to replace the turns it summarises (§5.7). | The summary is discarded; the context policy acts as `fail`. |

`on_session_start` and `on_session_end` carry `resumed`, true when the session was resumed from a store (§6.9). `before_memory_write` carries the fact's `text` and the memory's `scope`; `after_recall` carries the `query` (absent for an administrative call) and the recalled `items`; `on_memory_forget` carries `scope`, `ids` (`"all"` or the deleted items' ids) and `count`.

`ask` means the runtime MUST obtain a decision from the user (or an operator acting for them) before the action proceeds. A declined `ask` is a `deny`. How the runtime asks is runtime-defined.

Extensions MAY add events (§8). An event name that is neither in this table nor added by a declared extension MUST be rejected.

### 7.2 Entries

`hooks` and `guards` are mappings from event name to a sequence of entries.

```yaml
hooks:
  after_tool_call:
    - handler: audit-log
      with: { level: info }
guards:
  before_tool_call:
    - handler: cost-budget
      with: { max_usd: 5 }
    - handler: ask-on
      match: { tool: "shell.*" }
    - use: guardsets://acme/safe-shell@1
```

A handler entry has:

- `handler` (REQUIRED): the name of a handler the runtime registers, `^[a-z0-9][a-z0-9._-]*$`. The name is opaque: it is not a code path, module or URL, and the spec defines no handlers.
- `with`: a mapping passed to the handler. A handler MAY publish a JSON Schema for its `with:`; when it does, `with` (or `{}` when absent) MUST validate against it.
- `match`: narrows when the entry runs (§7.3).
- `when` (guards only): a condition (§5.3) that decides, once per session, whether the guard is part of it. Only allowed with `optional: true`.
- `optional` (guards only): `true` marks a guard that `when:` may remove.

Strings inside `with:` are templates (§5.2).

A guard entry MAY instead be `use: <guard set reference>` with no other keys than `when` and `optional`, which then apply to every guard the set adds. It is replaced, in place, by the guard set's entries for the same event. A guard set that has no entries for that event MUST be rejected when the set is expanded. Hook entries cannot `use` a set in `agent/v1`.

**Unknown handlers are errors.** A runtime MUST refuse to load an agent file that names a handler it has not registered, including handlers inside expanded guard sets. A runtime MAY register a handler for hooks only or for guards only; naming it in the other section MUST be rejected. Validators check handler names against a handler catalogue supplied by the runtime (§12.2).

### 7.3 Match

`match` is a mapping with one or more of these keys:

| Key | Matched against |
| --- | --- |
| `tool` | The tool's name: the key under `tools`, the name a tool set gives it, or the name an MCP server publishes. |
| `mcp` | The MCP server's key under `mcp`, for MCP tools. |
| `skill` | The skill's name, for events caused by a skill. |
| `memory` | The memory's name, for `before_memory_write`, `after_recall` on a memory, and `on_memory_forget`. |
| `knowledge` | The knowledge source's name, for `after_recall` on a search. |
| `path` | The tool call's path arguments, relative to the workspace root, with the path globs of §6.6. |
| `access` | `read` or `write`: narrows `path` to arguments read or written. |
| `host` | The hosts of the tool call's URL arguments, case-insensitively. |
| `component` | For `ui@1`'s `after_ui`: every component in the tree; the entry runs if any matches (§8.4). |
| `media` | The media types of the event's file parts (§5.5). It matches when any part's media type matches; an event with no file parts does not match. |

Each value except `access` is a glob or a sequence of globs. A sequence matches if any glob matches. A glob matches the whole name, case-sensitively; `*` matches any run of characters (including none and including `.`), `?` matches exactly one character, and every other character matches itself. `path` uses path globs instead (§6.6). `path` and `access` match when one path argument satisfies both, and `host` when one URL argument's host matches. An entry runs only if every key it gives matches; an entry whose `match` names something the event does not involve (for example `tool` on `before_turn`, or `path` on a call with no path arguments) does not run.

### 7.4 Evaluation

For each event the runtime:

1. Evaluates the agent's guards in the order written, with guard sets expanded in place. The first `deny` ends evaluation and the action is denied. If no guard denies and at least one returned `ask`, the runtime asks once. Otherwise the action is allowed.
2. Runs the event's hooks in the order written. Hooks see the final verdict.

A runtime MAY evaluate further guard layers it owns (for example organisation-wide and user-level guards, or the workspace guard of §6.6) before the agent's guards. A `deny` in any layer is final; an agent file cannot weaken a layer outside it. This specification defines only the agent layer.

A guard that fails (throws, times out) MUST be treated as `deny`. Checks fail closed.

### 7.5 Limits

`limits` bounds one session of the agent. Every key is optional; a limit that is not declared is unbounded.

```yaml
limits:
  max_turns: 50            # user turns per session
  max_steps: 40            # model calls within one turn
  max_tool_calls: 200      # per session, across all tools
  tokens:
    input: 2m              # per session; same k/m suffix as model.min_context
    output: 200k
  timeout: 30m             # wall clock per session
  turn_timeout: 5m         # wall clock per turn
  budget_usd: 5            # per session
  on_exceeded: end_turn    # end_turn (default) | end_session
```

| Key | Type | Counts |
| --- | --- | --- |
| `max_turns` | integer ≥ 1 | User turns: each `before_turn` … `after_turn`, including one a guard denies. A turn past it is refused before `before_turn`. |
| `max_steps` | integer ≥ 1 | Model calls in one turn: every call of the agentic loop, including retries and fallback calls (§5.6) and structured-output retries. The counter restarts each turn. |
| `max_tool_calls` | integer ≥ 1 | Tool calls the model asks for in the session, of every kind (function, agent, remote, tool-set and MCP tools), counted when the call is asked for, including calls a guard denies. |
| `tokens.input`, `tokens.output`, `tokens.total` | token count as `model.min_context` | Tokens the providers report for the session's model calls, including summariser calls (§5.7). Cached input tokens count as input: the counts are what the model read and wrote, not what was billed. |
| `timeout` | duration `^[1-9][0-9]*(ms\|s\|m\|h)$` | Wall-clock time from the session's start. |
| `turn_timeout` | duration | Wall-clock time from a turn's start. |
| `budget_usd` | number > 0 | What the session's model calls cost, as the runtime reports it. |
| `on_exceeded` | `end_turn` (default) or `end_session` | What a tripped limit ends. |

Limits are enforced by the runtime, before the agent's guards (as a runtime layer, §7.4), so no guard can allow past a limit. Where a harness has a native knob for a limit the adapter maps it; otherwise the runtime emulates it by counting events. An adapter declares how it counts model steps (`limits.steps`) and tokens (`limits.tokens`), and `budget_usd` needs the adapter's `cost_reporting` (`crew/v1` §12). **A declared limit that cannot be counted is refused at load time** (code `limit-unsupported`), never ignored.

**Tripping.** A limit trips when a counter would pass its cap: the turn past `max_turns`, the step past `max_steps`, the tool call past `max_tool_calls`, the deadline of `timeout` or `turn_timeout`, or reported tokens or spend that reach their cap. Before a trip takes effect the runtime fires `on_limit` with `{ limit, cap, used, counters }`. When at least one guard is attached to `on_limit` and none denies (an `ask` that is approved counts as allowing), the limit is extended once by its declared value (a `max_steps: 20` becomes 40 for that turn) and the session goes on; the next trip fires `on_limit` again. Otherwise the limit applies:

- `max_tool_calls` refuses the call: it does not run, and the model is told why, as for a denied call (`Tool call denied: limit-exceeded: max_tool_calls`). The turn goes on.
- Every other limit ends the turn: in-flight model and tool calls are cancelled, and the turn's result has the status `limit-exceeded`, the limit's name, the reason `limit-exceeded: <limit>` and the session's counters. `before_response` and `after_turn` do not run for it.
- With `on_exceeded: end_session`, and always for `timeout`, the session ends too, and `on_session_end` sees the reason `limit-exceeded`. With `end_turn` the session stays open; a session-wide counter that is exhausted (`max_turns`, `tokens`, `budget_usd`) refuses the next turn the same way.

**Reporting.** A session exposes its counters (`turns`, `steps` in the current turn, `tool_calls`, `tokens.input`, `tokens.output`, `tokens.total`, `cost_usd` and elapsed time), every turn result carries them, and `on_session_end` and `on_limit` see them, so hosts, evaluations and traces can show "used 3.20 of 5.00 USD". A runtime that stores sessions stores the counters with them, so resuming a session does not reset a budget.

**Composition.** Each applicable limit is enforced on its own, and the strictest wins: an agent's limits bound each of its sessions, a crew's bound its run (`crew/v1` §10, `crew/v2` §13), and a crew member's or template's `overrides.limits` tighten the agent's (a value above the agent's own is the error `limit-widened`; a crew can never loosen an agent's limit). A `type: agent` sub-agent has its own limits, and what it spends (tokens and cost) also counts against the calling session's. Switching models (§5.6) never resets a counter.

Limits that span sessions or users (concurrent sessions of one agent, per-user or per-day quotas, rate limits on a tool's real-world effects) are runtime policy, written as guard handlers with `with:` (for example a `rate-limit` guard on `before_tool_call`), not `limits`.

## 8. Extensions

Extensions let an agent file carry concerns the core does not define, such as a persona or emoji preferences, without changing `agent/v1`. Extensions **describe**; the runtime decides what, if anything, to do with an extension block.

### 8.1 Declaring

```yaml
extensions:
  - persona@1                    # bare: the runtime's default registry
  - ext://acme/emoji@2
  - file:./extensions/house      # a local extension
persona:
  name: Aunty Chan
emoji:
  style: sparse
```

Each entry of `extensions` is a reference of kind `ext`, a bare reference (§9.2) or a `file:` reference. Declaring an extension:

- lets the agent file use the top-level keys the extension owns, each validated against the extension's schema for it;
- adds the extension's events to the events hooks and guards may use.

A declared extension that cannot be resolved MUST make the file invalid; validation MUST NOT skip it. Declaring an extension without using its blocks is allowed.

### 8.2 Manifest

An extension part is a manifest document (`extension.yaml`, `extension.yml` or `extension.json` in a directory part, or the file itself for a single-file part) conforming to [`schema/extension.schema.json`](schema/extension.schema.json):

```yaml
spec: extension/v1
id: persona                      # MUST equal the reference's name
version: 1.0.0                   # exact semantic version; MUST equal the resolved version
description: A named character the agent speaks as.
blocks:
  persona:                       # a top-level key this extension owns
    description: The character the agent plays.
    schema:                      # JSON Schema (draft 2020-12) of the block's value
      type: object
      required: [name]
      properties:
        name: { type: string }
      additionalProperties: false
events:                          # optional new hook/guard events
  - name: on_persona_change
    description: The active persona changed.
```

Rules:

- A block key MUST match `^[a-z][a-z0-9_]*$` and MUST NOT be a core top-level key (§3).
- Two declared extensions MUST NOT own the same key, and the same extension `id` MUST NOT be declared twice.
- Each block's `schema` MUST be a valid JSON Schema. An extension SHOULD close its objects (`additionalProperties: false`) so typos in its block are caught.
- Event names MUST match `^[a-z][a-z0-9_]*$`. An extension that adds an event documents when it fires and what a `deny` means.
- A manifest MAY carry `metadata` (§3.1) for registries and galleries (owner, licence, tags). An icon there is presentation only: an `https://` URL.

A block MAY declare `references`: the strings inside the block that are part references, by JSON Pointer into the block's value, each with the registry kind it accepts (`file:` references are always accepted as well):

```yaml
blocks:
  ui:
    references: { /library: ui-lib }
    schema: { type: object, properties: { library: { type: string } } }
```

A validator checks each such reference like a core one (§9: syntax, kind, `file:` containment and existence), and a lock file pins it (§12.3).

This repository ships two sample extensions, [`persona@1`](registry/ext/crewcompose/persona/1.0.0/extension.yaml) and [`emoji@1`](registry/ext/crewcompose/emoji/1.0.0/extension.yaml), and the bundled extensions of §8.3.

### 8.3 Bundled extensions (informative)

Three extensions describe what most runtimes want to know about every agent, and this repository's runtimes act on them by default:

- [`otel@1`](registry/ext/crewcompose/otel/1.0.0/extension.yaml): OpenTelemetry traces, metrics and logs for every session, turn, model call, tool call, guard check and crew step, named and attributed by the OpenTelemetry semantic conventions for generative AI (`invoke_agent`, `chat`, `execute_tool`, `gen_ai.usage.input_tokens` and so on), so any collector or dashboard reads them. Telemetry is on whenever an OTLP endpoint is configured, by the OpenTelemetry environment variables or by the block's `endpoint`, and is a no-op otherwise; the `otel:` block only tunes it (service name, protocol, signals, sampling, resource attributes, and whether prompt and response content is recorded, off by default).
- [`mlops@1`](registry/ext/crewcompose/mlops/1.0.0/extension.yaml): each run (a session) is recorded as an experiment run, with its params, token use, cost and outcome, its evaluation scores, and which prompt and model version produced it: the prompt's content hash and its locked integrity (§12.3), the lock file's hash, the preferred models and the model the harness reported. The `mlops:` block names an exporter (`mlflow`, `langfuse`, `wandb` or one the runtime registers) and the evaluators to score each run with; it never carries a tracking server's address or credentials, which the runtime holds.
- [`ui@1`](registry/ext/crewcompose/ui/1.0.0/extension.yaml): generative UI — an agent answers with a tree of components from a declared component library, in place of (or next to) prose (§8.4).

Endpoints and headers in an `otel:` block are `${secret:NAME}` placeholders only (§10). A runtime that cannot honour a declared `mlops:` block (no such exporter, an evaluator it does not have, a missing credential) refuses to bind the agent rather than run it untracked.

### 8.4 Generative UI: `ui@1`

The `ui@1` extension lets an agent answer with UI: a tree of components from a declared component library, which the host renders, in place of (or next to) prose. Crew Compose stays out of UI frameworks: a library is data (a JSON Schema and walk rules), components are opaque, and every UI answer has a text fallback.

```yaml
extensions: [ui@1]
ui:
  library: ui-lib://crewcompose/openui@1     # the component library; locked like any part
  components: [card, table, form, "acme.*"] # optional allow-list (globs) checked on every node
  fallback: text                            # text (default), markdown or omit
  max_bytes: 65536                          # the largest tree, as compact JSON
output: { kind: ui }                        # answers are trees from ui.library (§5.4)
guards:
  after_ui:
    - { handler: deny-on, match: { component: form } }
```

**Component library parts.** `ui.library` is a reference of kind `ui-lib` or a `file:` reference. A library part is a `ui-library/v1` manifest ([`schema/ui-library.schema.json`](schema/ui-library.schema.json)), `library.yaml` (or `.yml`, `.json`) in a directory part or the file itself:

```yaml
spec: ui-library/v1
id: openui                        # MUST equal the reference's name
version: 1.0.0                    # MUST equal the resolved version
format: openui-json               # the wire format's name, informative
tree:
  component: component            # the field that names a node's component (default component)
  children: [children, slots/*]   # where children live: a field, or every value of a mapping (default [children])
components:                       # optional catalogue: what each is for, and its text fallback
  card: { description: A titled card., fallback: "{{props.title}}" }
schema: { $ref: "#/$defs/node", $defs: { node: { type: object, required: [component] } } }
```

The library's `schema` is the JSON Schema of a whole tree. **Whatever it accepts is a valid tree**, including components the catalogue does not list (a host's own, such as `acme.trip-carousel`): a library that wants an open world accepts any component name, and one that wants a closed set enumerates them. No component needs registering beyond that. Crew Compose never interprets component names or props; it only walks a tree by the library's `tree` rules to list its components.

**Answers.** With `output: { kind: ui }` (§5.4) the model produces a tree, which the runtime validates against the library's schema, the `ui.components` allow-list (when given; checked on every node) and `max_bytes`, retrying and failing closed like any declared output. Runtimes and adapters MUST NOT rewrite, drop or re-encode a valid tree: the host receives the same JSON value that was validated. Declaring `ui@1` without `output: { kind: ui }` declares the library only. UI that the model may give or not is `output: { kind: ui, require: false }`.

**The `ui` event.** A valid tree travels as a `ui` event next to the answer's text:

```json
{ "type": "ui", "id": "s1:ui:1", "library": "ui-lib://crewcompose/openui@1.0.0",
  "payload": { "component": "card", "props": { "title": "Lisbon: €420" } },
  "fallback": "Lisbon: €420", "fallbackType": "text/plain" }
```

`library` names the exact resolved version. `fallback` is the tree as text: each node's catalogue `fallback` template, where `{{path}}` reads the node's own fields (the crew/v2 template syntax, `{{path?}}` for optional ones), one line per node, children after their parent. With `fallback: markdown` the library's templates are Markdown (`fallbackType: text/markdown`); with `fallback: omit` there is none. When the model gives no text of its own, the answer's text is the fallback. A host that cannot render UI shows the text and the fallback; it never loses the answer silently.

**Guards.** `ui@1` adds the event `after_ui`: a tree validated and about to reach the host, once per tree. Its `match` takes `component`, which matches when **any** node of the tree has a matching component (found by the library's walk rules). The event's data holds `ui` (the event above), `input` and `response`. A `deny` (or a guard that fails) withholds the tree: the user gets the text fallback instead, and the turn still answers. `before_response` then sees the answer as it will be delivered.

**Not in `ui@1`.** Trees are whole values: there are no partial trees or patches while the model streams. Payloads are data validated against a schema; they never carry executable code (scripts, inline handlers, raw HTML), and a renderer that executes anything from a payload is outside this specification. How a user's interaction with UI (a form submission, a button) comes back is the host's: the reference library says a host sends it back as the user's next message.

## 9. References

Everything outside the agent file is pulled in by reference. There is no inheritance and no `extends`: sharing happens only by referencing a part.

### 9.1 Syntax

```abnf
reference     = registry-ref / bare-ref / file-ref
registry-ref  = kind "://" registry "/" name [ "@" version ] [ "#" integrity ]
bare-ref      = name [ "@" version ] [ "#" integrity ]      ; extensions only
file-ref      = "file:" relative-path

kind          = "skills" / "prompts" / "ext" / "guardsets" / "toolsets" / "mcp" / "evals"
              / "knowledge" / "schemas" / "ui-lib"
              / "agent" / "pattern"                         ; crew/v1 only
registry      = lower-digit *( lower-digit / "." / "-" )
name          = lower-digit *( lower-digit / "." / "_" / "-" )
version       = 1*DIGIT [ "." 1*DIGIT [ "." 1*DIGIT [ "-" prerelease ] ] ]
prerelease    = 1*( ALPHA / DIGIT / "." / "-" )
integrity     = "sha256-" 64HEXLOWER
lower-digit   = %x61-7A / DIGIT
```

Examples: `skills://skillhub/xyz`, `skills://skillhub/code-review@1.4`, `prompts://acme/reviewer@2.0.1#sha256-<64 hex>`, `persona@1`, `file:./prompts/reviewer.md`.

### 9.2 Kinds and where they may appear

| Field | Accepted references |
| --- | --- |
| `extensions[]` | `ext://`, bare, `file:` |
| `prompt_ref` | `prompts://`, `file:` |
| `skills[]` | `skills://`, `file:` |
| `tools.<name>.use` | `toolsets://`, `file:` |
| `tools.<name>.ref` (agent tool) | `file:` |
| `mcp.<name>.ref` | `mcp://`, `file:` |
| `guards.<event>[].use` | `guardsets://`, `file:` |
| `knowledge.<name>.use` | `knowledge://`, `file:` |
| `metadata.icon` | `file:` (or an `https://` URL, which is not a reference) |
| `evals[]` | `evals://`, `file:` |
| `output.schema_ref` | `schemas://`, `file:` |
| an extension block's `references` (§8.2), e.g. `ui.library` of `ui@1` | the kind the manifest names, `file:` |

The kinds `agent://` and `pattern://` are used by crew files ([`CREW_SPEC.md`](CREW_SPEC.md) §13); no field of an agent file accepts them.

A registry reference of the wrong kind for its field MUST be rejected. An unknown kind MUST be rejected. A bare reference (`persona@1`) is accepted only in `extensions`; it resolves against a default registry that the runtime configures. A runtime with no default registry MUST reject bare references.

### 9.3 Versions

The version in a reference is a constraint, matched against the exact semantic versions the registry offers:

| Written | Matches |
| --- | --- |
| (none) | the highest release |
| `1` | the highest `1.x.y` release |
| `1.4` | the highest `1.4.y` release |
| `1.4.2` or `1.4.2-rc.1` | exactly that version |

Pre-release versions match only an exact constraint. Versions compare by semantic versioning 2.0.0 precedence. No match is an error.

### 9.4 Integrity

A reference MAY end with `#sha256-<hex>`, the lowercase hex SHA-256 content hash (§9.7) of the part it must resolve to. A part whose hash differs MUST be rejected. Use it to pin a part from a registry you do not control.

### 9.5 `file:` references

`file:<path>` names a file or directory relative to the directory that contains the agent file. The path:

- MUST use `/` separators and MUST NOT be absolute, start with `~`, start with a drive letter, or contain whitespace, `#` or `?`;
- is normalised (`.` and `..` segments resolved) and MUST NOT then name the agent file's directory itself or anything outside it;
- MUST, after following symbolic links, still lie inside that directory; this applies to every file in a referenced directory too.

A `file:` reference to something that does not exist MUST be rejected.

### 9.6 Registries

How a registry is reached and queried is outside this specification. A registry MUST, given a kind, registry name, part name and version constraint, either return the exact version and content of one part or fail. The URI shape above is the whole contract between agent files and registries; this repository's `DirectoryRegistry` and `MemoryRegistry` are stub implementations of it for testing and examples, and its `HttpRegistry` implements the HTTP profile below.

#### 9.6.1 HTTP registry profile (informative)

This profile is one way to serve a registry over HTTP. It is not required, and it adds nothing to the contract above; it exists so that independent clients and servers can interoperate. A server can be plain static files.

Given a base URL `<base>` (ending in `/`), a part `<kind>://<registry>/<name>` lives under `<base><kind>/<registry>/<name>/`, each segment percent-encoded:

- `GET …/index.json` lists the part's versions. A `404` means the part does not exist.

  ```json
  {
    "versions": {
      "1.4.2": { "type": "tree", "integrity": "sha256-…", "files": ["SKILL.md", "notes/checklist.md"] },
      "1.0.0": { "type": "file", "integrity": "sha256-…", "files": ["prompt.md"] }
    }
  }
  ```

  `type` is `tree` for a directory or `file` for a single file (then `files` has exactly one entry). A version entry MAY also carry `metadata`, a copy of the part's catalogue metadata (§3.1) made at publish time, with a `file:` icon written as the path of the icon file inside the version (`"icon": "icon.svg"`); it is informative, and a client MUST NOT trust it over the part's content. `integrity` is the version's content hash (§9.7). Each entry of `files` is a `/`-separated relative path with no empty, `.` or `..` segments.
- `GET …/<version>/<path>` returns the bytes of one file of one version.

A client:

1. selects the highest version in the index that matches the reference's constraint (§9.3); none is a not-found error;
2. downloads every listed file and MUST reject the part when its content hash differs from the index's `integrity`, before the lock file (§12.3) or a `#sha256-` pin (§9.4) is consulted;
3. MAY cache a version's content locally and serve it without a request, as published versions are immutable; it MUST re-hash cached content and treat a mismatch as a miss. A client that caches exact versions resolves a locked agent without the network once its parts are fetched;
4. records the canonical reference `<kind>://<registry>/<name>@<version>` as the lock entry's `url`, so the lock file does not depend on which server or mirror served the part.

When a registry needs authentication, the client sends `Authorization: Bearer <token>`. The token is taken from the runtime's secret store by name (§10); it is never written in an agent file, a registries file or a registry URL, and the client SHOULD NOT forward it across a redirect.

A runtime that reaches several registries routes each reference by its registry name: a *resolver chain* maps registry names to resolvers (an HTTP registry, a directory, anything else) and sends bare references to its default registry; a reference to a registry with no resolver is an error. The reference CLI reads such a chain from a registries file:

```yaml
default: crewcompose
registries:
  crewcompose: { dir: ./registry }
  acme: { url: https://registry.acme.dev/, token: { secret: ACME_REGISTRY_TOKEN } }
```

[`conformance/registry`](conformance/registry) holds a reference server and the cases both reference implementations pass.

### 9.7 Content hash

A part's content hash is computed over its bytes:

- A single file: SHA-256 of the file's bytes.
- A directory: SHA-256 of the listing formed by one line per regular file in the tree, `<lowercase hex SHA-256 of the file>␠␠<path>\n`, where `<path>` is the file's `/`-separated path relative to the directory, sorted by the bytes of its UTF-8 encoding. This is the output of `sha256sum` over the files in `LC_ALL=C` sort order.

Hashes are written `sha256-<64 lowercase hex digits>`.

## 10. Secrets

Agent files MUST NOT contain secrets. Credentials are written as placeholders that the runtime fills from its own secret store:

```text
${secret:NAME}          NAME = [A-Z][A-Z0-9_]*
```

```yaml
headers:
  Authorization: "Bearer ${secret:GITHUB_TOKEN}"
env:
  DATABASE_URL: "${secret:DATABASE_URL}"
```

- A placeholder whose NAME does not match is an error anywhere in the file.
- In MCP `headers` and `env` values and remote agents' `headers` values, any `${...}` other than `${secret:NAME}` is an error, and a value whose key names a credential (for example `Authorization`, `*_TOKEN`, `*_KEY`, `*PASSWORD*`, `Cookie`) MUST consist only of placeholders, optionally with an authentication scheme word (`Bearer`, `Basic`, `Token`, `Digest`).
- A remote agent's `auth.bearer` MUST consist only of placeholders.
- In a memory's or knowledge source's `with:`, at any depth: any `${...}` other than `${secret:NAME}` and `${env:NAME}` (§10.2) is an error; a value whose key names a credential MUST consist only of secret placeholders, optionally with an authentication scheme word; and a key naming an endpoint or connection (for example `endpoint`, `*url*`, `uri`, `host`, `hostname`, `dsn`, `conn`, `connection*`), or a string holding a URL with a scheme, is an error, even as a placeholder. Provider endpoints and connection strings belong to the runtime.
- A string anywhere in the file that has the shape of a well-known credential (API keys, access tokens, private keys, JSON Web Tokens, `user:password@` in a URL) is an error.

A runtime MUST NOT log placeholder values after substitution. An agent file names secrets; it never carries them.

### 10.1 Declared secrets

```yaml
secrets:
  GITHUB_TOKEN:
    description: Reads issues for order context.        # used by mcp.github, through its placeholder
  STRIPE_API_KEY:
    description: Issues refunds.
    used_by: [tools.refund_order]                       # used out of sight, by the tool's binding
  SENTRY_DSN:
    description: Error reporting from the audit-log hook.
    optional: true
    used_by: [handlers.audit-log]
```

`secrets` names every secret the agent needs, up front, by name and never by value. Each key is a secret NAME and each entry has `description` (REQUIRED), `optional` (default `false`) and `used_by`: the parts that use it, as `mcp.<server>`, `tools.<tool>` (for a tool set, the `use` entry's key), `handlers.<handler>` or `extensions.<block>`.

The block is optional, and stays optional in `agent/v1`. When it is present it MUST be complete:

- every `${secret:NAME}` in the file is declared (`undeclared-secret`);
- every secret a handler the file names needs, by the runtime's handler catalogue (§12.2), is declared (`undeclared-secret`);
- every declared secret is used, by a placeholder, a `used_by` entry or a catalogued handler (`unused-secret`);
- `used_by` names parts the file has and, when written, lists every part whose placeholders use the name (`used-by`). The validator finds the parts a placeholder shows; `used_by` adds the ones it cannot see, such as a function tool's binding.

When the block is absent, the set is derived from the file's placeholders and a validator says the file's secrets are undeclared. A runtime's tool registry MAY publish the secrets each function-tool binding needs; a runtime resolves a registry-published need for a tool against a declared file as follows: a secret the file does not declare under `secrets` MUST be refused; a declared secret whose entry wrote `used_by` and does not name the tool's part MUST also be refused, naming the secret, the tool and the fix (add the tool's part to `used_by`), rather than silently granting the tool the secret; a declared secret whose entry did not write `used_by` grants the tool the secret, as a registry's published needs apply when the file does not declare its secrets at all.

Params are values the caller supplies; secrets are values the runtime supplies. A param MUST NOT carry a secret.

### 10.2 Environment

```yaml
environment:
  AWS_REGION: { description: Region for the docs bucket, default: eu-west-1 }
mcp:
  docs: { command: npx, args: [-y, "@acme/docs-mcp"], env: { AWS_REGION: "${env:AWS_REGION}" } }
```

`environment` names the non-secret host values the agent needs. Each entry has `description` (REQUIRED), an optional string `default` and `used_by` (as for secrets). They are read as `${env:NAME}` placeholders (NAME as for secrets) wherever a secret placeholder may appear, and every one MUST be declared (`undeclared-environment`). A credential is never an environment value: a value whose key names a credential (§10) MUST NOT use `${env:...}`. There is no pass-through: only declared names are read, and the host's environment never reaches a part wholesale.

### 10.3 Pre-flight and exposure

Before `on_session_start`, and so before any session event fires, the runtime resolves every environment value without a default and every secret the file needs: for a file that declares its secrets, every declared secret that is not optional; for one that does not, every secret the runtime fills itself (in MCP servers and remote agents), as before declarations existed. An extension or handler that reads a placeholder from its own block in an undeclared file decides what a missing value means. If any is missing the session does not start: the runtime refuses with one error that lists every missing name and the parts that use it (`secret-missing`).

```text
support-desk: cannot start: missing secrets STRIPE_API_KEY (tools.refund_order), GITHUB_TOKEN (mcp.github)
```

A missing optional secret disables the parts that use it, with a reason the operator can see: an MCP server whose placeholders name it is not connected, and a tool that uses it is not offered. A placeholder is never sent as literal text.

A runtime exposes to each part only the secrets and environment values that part uses: an MCP server receives what its own `headers` and `env` name, a function tool's binding the names whose users include it, and a local MCP server does not inherit the host's environment beyond what it needs to start. Declaring a name never makes it available to a part that does not use it. Traces and session records carry secret names, never values.

Per-user delegated credentials (a tool acting for the user with OAuth scopes) are not part of this minor version; for remote MCP servers, MCP's own authorisation applies.

## 11. Versioning

`spec: agent/v1` names the schema and its major version. Within `agent/v1`, changes are additive only (minor): new optional keys, new reference kinds, new events. A change that would make a valid `agent/v1` file invalid, or change its meaning, requires `agent/v2`.

Minor additions so far: remote agent tools (`type: agent` with `remote:`, §6.1), added with `crew/v1`; `{{params...}}` templates (§5.2) and `when:` conditions (§5.3); catalogue `metadata` (§3.1); `evals` with the `evals` reference kind and the `judge` handler kind (§3.2, [`EVALS_SPEC.md`](EVALS_SPEC.md)); `io`, file params and `match: { media: … }` (§5.5, §5.1, §7.3); `output` (§5.4), the `schemas` and `ui-lib` reference kinds, `match: { component }` (for `ui@1`'s `after_ui`), extension block `references` (§8.2); `limits` (§7.5), `model.fallback` (§5.6), `model.context` (§5.7) and the events `on_limit`, `on_model_switch`, `before_compaction` and `after_compaction` (§7.1); the `workspace` block and the `path`, `access` and `host` match keys (§6.6, §7.3); declared `secrets` and `environment`, `${env:NAME}` placeholders and pre-flight (§10.1–§10.3), with a `secrets` list on handler catalogue entries (§12.2); and `memory`, `knowledge` and `session` (§6.7–§6.9), the `knowledge://` kind, the `before_memory_write`, `after_recall` and `on_memory_forget` events, the `memory` and `knowledge` match keys, and the `memory` and `knowledge` handler catalogue kinds. Templates replace the earlier "a runtime MAY substitute params into the prompt": only `{{params...}}` holes are filled, and any other `{{ }}` keeps its meaning as plain text. A file without limits, fallback or a context policy keeps its meaning: no limits, no fallback and the harness's own context handling. Knowledge manifests (`knowledge/v1`), extension manifests (`extension/v1`), tool sets (`toolset/v1`), guard sets (`guardset/v1`), MCP server parts (`mcp/v1`), UI component libraries (`ui-library/v1`) and handler catalogues (`handlers/v1`) are versioned the same way.

## 12. Validation and locking

### 12.1 What a validator checks

A conforming validator MUST check, for one agent file:

1. YAML well-formedness and duplicate keys (§2).
2. The core JSON Schema (`agent.schema.json`), and that an agent tool has only one of `ref` and `remote` (§6.1).
3. Exactly one of `prompt` and `prompt_ref` (§4).
4. Reference syntax, kind-per-field and `file:` containment and existence (§9).
5. Every declared extension resolves to a valid manifest; ownership conflicts; each owned block against its schema; unknown top-level keys (§3, §8).
6. Event names against the core events plus declared extensions' events (§7.1).
7. When the runtime supplies a handler catalogue: handler names, hook/guard kind and `with:` schemas (§7.2). A `with:` that holds a template is checked when a session fills it instead (§5.2).
8. Secrets (§10).
9. Templates and conditions (§5.2, §5.3): each `{{params...}}` hole is a dotted path naming a declared param; each `when:` is a well-formed condition whose paths name declared params; and each guard with `when:` is marked `optional: true`. The text a `prompt_ref` resolves to is checked when it is resolved.
10. Media: `io` patterns belong to their modality; file params have a media type pattern and only `base64` as an encoding; and no template hole names a file param itself (§5.1, §5.5).
11. Catalogue metadata: SPDX syntax, icons, localised strings and starter prompts' `params` (§3.1).
12. Eval suites named in `evals`, when they resolve (§3.2).
13. Memory and knowledge: generated tool names against the agent's tools (§6.7.2) and, with a catalogue, provider names, kinds and `with:` schemas (§12.2).
14. `output`: one schema for `kind: json` that compiles (inline or by reference), `ui@1` declared for `kind: ui`, and a `ui.library` that is a valid `ui-library/v1` part whose schema compiles (§5.4, §8.4).
15. Declared secrets and environment (§10.1, §10.2), including the secrets catalogued handlers need.
16. The workspace: `cwd` containment, path globs, and remote endpoints against `network.allow` (§6.6).

Sub-agent files are agent files in their own right and are validated separately. Guard sets, tool sets and MCP server parts are validated by the runtime when it expands them.

The reference validator reports each problem with a stable code, a JSON Pointer into the document and, for files, a line and column:

| Code | Meaning |
| --- | --- |
| `yaml` | Not well-formed YAML, or a duplicate key. |
| `schema` | Fails the core JSON Schema. |
| `unknown-key` | A top-level key no declared extension owns. |
| `prompt` | Neither or both of `prompt` and `prompt_ref`. |
| `invalid-reference` | Malformed reference or unknown kind. |
| `reference-kind` | Reference of the wrong kind for its field. |
| `file-escape` | `file:` path leaves the agent file's directory. |
| `file-not-found` | `file:` target does not exist. |
| `reference-unresolved` | A registry reference did not resolve (locking). |
| `integrity-mismatch` | Content differs from a `#sha256-` pin or the lock file. |
| `extension-unresolved` | A declared extension did not resolve. |
| `extension-invalid` | Bad manifest, id or version mismatch, or block schema that does not compile. |
| `extension-conflict` | Extension claims a core key or another extension's key, or is declared twice. |
| `extension-block` | Block fails its extension's schema. |
| `unknown-event` | Hook or guard event that is not defined. |
| `hook-only-event` | A `guards:` entry on an event that only runs hooks. |
| `unknown-handler` | Handler not in the runtime's catalogue. |
| `handler-kind` | Hook-only handler used as a guard, or the reverse. |
| `handler-with` | `with:` fails the handler's schema. |
| `unknown-provider` | Memory or knowledge provider not in the runtime's catalogue. |
| `provider-kind` | Provider not registered for memory (or for knowledge). |
| `provider-with` | A memory's or knowledge source's `with:` fails the provider's schema. |
| `literal-secret` | A credential written literally. |
| `invalid-secret-placeholder` | Malformed placeholder, a placeholder that is neither `${secret:NAME}` nor `${env:NAME}`, or a credential read from `${env:NAME}`. |
| `interpolation` | A `{{params...}}` hole holds something other than a dotted path. |
| `unknown-param` | A template or condition reads a param the agent does not declare, or a condition reads something other than `params`. |
| `condition` | A `when:` string is not one comparison of the allowed forms. |
| `required-guard` | A guard has `when:` but is not marked `optional: true`. |
| `io` | An `io` media type pattern under the wrong modality, a malformed file param, or a template that would inline one. |
| `metadata-license` | `metadata.license` is not a valid SPDX license expression. |
| `metadata-icon` | `metadata.icon` has the wrong type or size, or is an unsafe SVG. |
| `metadata-locale` | A localised string lacks `metadata.default_locale`. |
| `metadata-params` | A starter prompt's `params` names an unknown param or fails its schema. |
| `evals-invalid` | An eval suite named in `evals` is not a valid `evals/v1` document. |
| `output-schema` | `output` has neither or both of `schema` and `schema_ref`, a schema that does not compile, or a `ui.library` that is not a valid component library. |
| `output-kind` | `kind: ui` without `ui@1` declared, or with `schema`, `schema_ref` or `text`. |
| `undeclared-secret` | With a `secrets` block: a placeholder, or a catalogued handler, needs a secret the block does not declare. |
| `unused-secret` | A declared secret nothing uses. |
| `used-by` | A `used_by` entry names a part the file does not have, or leaves out a part whose placeholder uses the name. |
| `undeclared-environment` | An `${env:NAME}` the `environment` block does not declare. |
| `workspace-escape` | A workspace `cwd` that is absolute or leaves the root. |
| `workspace-glob` | A malformed workspace path glob. |
| `workspace-egress` | A remote MCP server or remote agent whose endpoint `network.allow` leaves out. |

At run time, a turn whose answer never matched the declared output fails with the code `output-invalid` (§5.4).

`crew/v1` adds codes of its own for crew files ([`CREW_SPEC.md`](CREW_SPEC.md) §15), among them `limit-widened`.

A runtime additionally refuses, when it loads an agent, a part its harness cannot carry: a declared limit it cannot count (`limit-unsupported`, §7.5), a `model.fallback` or `model.context` its harness cannot honour (§5.6, §5.7), and a workspace it cannot enforce at the strength asked for (§6.6, naming each part); and, before a session starts, missing secrets and environment values (`secret-missing`, §10.3).

### 12.2 Handler catalogue

A runtime publishes the handlers it registers as a `handlers/v1` document ([`schema/handlers.schema.json`](schema/handlers.schema.json)) so validators can check handler names without the runtime:

```yaml
spec: handlers/v1
handlers:
  cost-budget:
    kinds: [guard]               # hook, guard, gate (crew/v2) or judge (evals); default hook and guard
    schema:                      # JSON Schema for `with:`
      type: object
      required: [max_usd]
      properties: { max_usd: { type: number, exclusiveMinimum: 0 } }
  audit-log:
    kinds: [hook]
    secrets: [SENTRY_DSN]        # secrets the handler's code needs (§10.1)
```

Memory and knowledge providers are published in the same catalogue, with kind `memory` or `knowledge`; their `schema` checks the `with:` of each memory or knowledge source that names them:

```yaml
  mem0:
    kinds: [memory]
    schema: { type: object, properties: { collection: { type: string } }, additionalProperties: false }
```

A validator run without a catalogue cannot check handler or provider names and MUST say so in its output rather than report the file as fully checked.

### 12.3 Lock file

Resolving an agent file's references writes a lock file next to it with the same base name and the extension `.lock` (`config.yaml` → `config.lock`). Same agent file plus same lock file ⇒ same parts. The lock records every part the file references, whatever its `when:` (§5.3): params choose among locked parts, never add one.

The lock file is JSON:

```json
{
  "lockVersion": 1,
  "references": {
    "skills://skillhub/code-review@1.4": {
      "integrity": "sha256-b5ea7e3c…",
      "kind": "skills",
      "url": "skills://skillhub/code-review@1.4.2",
      "version": "1.4.2"
    },
    "file:./prompts/reviewer.md": {
      "integrity": "sha256-b5347825…",
      "kind": "file",
      "url": "file:prompts/reviewer.md"
    }
  },
  "spec": "agent/v1"
}
```

- `references` has one entry per distinct reference string, keyed by the string exactly as written in the agent file.
- `kind` is the reference kind or `file`; `version` is the exact resolved version (registry references only); `url` is where the part was resolved from; `integrity` is its content hash (§9.7).
- The serialisation is canonical: object keys sorted, two-space indentation, a final newline. Resolving the same agent file against the same registry content MUST produce a byte-identical lock file, regardless of reference order or the agent file's location on disk.

When a lock file exists:

- A registry reference with an entry MUST resolve at the locked `version`, and its content MUST hash to the locked `integrity`; otherwise it is an `integrity-mismatch`. Re-locking keeps locked versions unless the operator asks for an update.
- `file:` references are held to their locked `integrity` as well when the agent is loaded or validated; a changed local file is an `integrity-mismatch` until the lock is regenerated. Re-locking re-hashes `file:` references.
- A runtime MUST hold every reference to the lock. A validator given the lock MUST hold the references it resolves (extensions and `file:` references) to it; checking that a lock is current (`crewcompose lock --check`) resolves the rest.
- A reference with no entry (because it was added or edited) resolves normally; the lock file is then out of date and SHOULD be regenerated.

A sub-agent file is locked by its content hash in the parent's lock file; its own references are locked by its own lock file.

Knowledge parts are locked like any part, so a changed document is an `integrity-mismatch`. A live knowledge store cannot be locked; the lock records it under `live`, keyed by the source's name, so a reader sees which answers are not reproducible. The key is absent when there are none:

```json
"live": { "handbook": { "kind": "knowledge", "provider": "docket" } }
```

A `file:` icon (§3.1.1) is locked like any reference. Eval suites (§3.2) are not: `references` never lists `evals` entries, so cases can change without changing the agent's lock. `crewcompose lock --evals` writes their lock, `<base>.evals.lock`, in the same format with `"spec": "evals/v1"`.

## 13. Security considerations

- **No code in configuration.** Handlers, function tools and MCP servers are named, not implemented, in the agent file, so loading an agent file never imports or evaluates code from it. Local MCP `command`s are executed by the runtime, which decides whether and how to sandbox them.
- **Fail closed.** Unknown keys, events, handlers and extensions are errors; guard failures deny; unresolved extensions invalidate the file.
- **Containment.** `file:` references cannot read outside the agent file's directory, including through symbolic links.
- **Supply chain.** Registry parts are pinned by version and hash in the lock file and can be pinned inline with `#sha256-`.
- **Secrets.** Agent files name secrets and never contain them; detection of literal credentials is a safety net, not a guarantee. Declared secrets are checked before a session starts, and each part sees only the secrets it uses.
- **Params are data, not code.** Templates and conditions only read and compare values; a param can never run code, name a secret, or remove a guard that is not marked `optional: true`.
- **Memory is personal data.** Its scope, retention and guards are in the file, not in a provider: every write and every recall passes a guard event, a memory is never read outside its scope, and recalled text arrives with the input rather than the system prompt. Provider credentials stay in the runtime.
- **Workspace.** A declared boundary is enforced by the host or a runtime guard, never by the model, and a boundary that cannot be enforced is refused rather than weakened. Sub-agents and crew members never get a wider boundary than they are granted.
- **Media.** A harness that cannot carry a modality refuses the agent instead of dropping media; URL parts are fetched only with the host's say, after guards have seen them; guards see media types and sizes, not bytes.

## Appendix A. What we borrowed from Omnigent, and what we did not

[Omnigent](https://github.com/omnigent-ai/omnigent) is an open-source meta-harness: it runs Claude Code, Codex, Pi and custom agents behind one gateway, with policies, sandboxing and live shared sessions, and describes each agent in a declarative YAML file ([Agent YAML spec](https://github.com/omnigent-ai/omnigent/blob/main/docs/AGENT_YAML_SPEC.md); [design rationale](https://omnigent.ai/blog/declarative-agent-configuration)). We are not building a gateway or a multi-harness executor; we have our own session model, conversations and tools. We read Omnigent for its configuration ideas only (December 2026).

### Borrowed

| Omnigent | `agent/v1` | Why |
| --- | --- | --- |
| `tools` as a named map with a `type` discriminator, JSON Schema `parameters` | `tools` with `type: function` / `type: agent` and `parameters` | Familiar, maps one-to-one onto how models see tools, and validates with plain JSON Schema. |
| Sub-agents as tools (`type: agent`) | `type: agent` with `ref` | Composing agents through a tool call keeps each agent independent. We keep the idea and drop the inline form (see below). |
| MCP servers with `command`/`args` (stdio) or `url` + `headers` (remote), and a `tools` allow-list | The same three ideas in a dedicated `mcp:` block, plus `ref` to a registered definition | It is how MCP clients already configure servers. We moved servers out of `tools` because a server is a connection, not a tool; it keeps tool names flat and lets guards match on `mcp`. |
| Typed `params` | `params` as JSON Schemas | Agents need instantiation inputs; JSON Schema needs no new vocabulary. |
| `reasoning_effort: low \| medium \| high \| xhigh` | `model.reasoning` | A harness-neutral preference every major provider can map. |
| `prompt` inline or `instructions` from a file | `prompt` or `prompt_ref` (file or registry) | Long prompts belong in their own file; shared prompts belong in a registry. |
| Policies that run on request, response, tool call and tool result, configured through parameters (`factory_params`) | `guards` on named events with `with:` | Same insertion points, made explicit as an event list that hooks share. |
| Uploads with unregistered policy handlers are rejected | Unknown handler ⇒ load error | A check that silently does nothing is worse than none. |
| Policies enforced outside the model, so they cannot be prompted away | Guards are runtime handlers; the agent file only names them | The guarantee belongs to the runtime; the spec makes the request explicit and checkable. |
| Agent bundles with `skills/` and `tools/` directories next to `config.yaml` | `file:` references, contained to the agent's directory | Local parts stay simple; containment makes them safe to load. |

### Not borrowed

| Omnigent | Why not |
| --- | --- |
| `executor` (`harness`, `model`, `auth`) and harness-specific `config` | Choosing providers, harnesses and credentials is the runtime's job. `agent/v1` keeps model *preferences* only. |
| Python import paths for function tools (`callable:`) and policies (`handler: my_package.policies.pii_guard`) | Ties the spec to one language and one runtime. Handlers and functions are opaque names the runtime registers. |
| CEL policy expressions in the config | A policy language inside the config is a second language for every author and every runtime. A runtime can still register a `cel` guard handler that takes `with: { expr: … }`. |
| `os_env`, sandboxes, terminals, TCP egress, credential proxy | Operating-system access and isolation are runtime concerns. An agent file may *state* its boundary (`workspace`, §6.6) and the secrets and environment values it needs (§10.1, §10.2); how they are enforced and supplied stays the runtime's. |
| `tool_groups`, `async`, `cancellable`, `timers` | Toggles for Omnigent's own built-in tools; meaningless outside Omnigent. |
| `inherit` and `spec: self` for sub-agents | No inheritance in `agent/v1`; share only by reference so every file reads on its own. |
| Policies as one combined mechanism | Split into hooks (observe, cannot block) and guards (verdict), so a reader knows which entries can stop an action. |
| Gateway routing, multi-harness orchestration, live sessions | Out of scope: this is a configuration DSL. |

### Added beyond Omnigent

- **Declared, schema-validated extensions** (§8) instead of free-form keys, so agents can carry personas, emoji preferences and similar without changing the core and without losing typo detection.
- **One reference scheme** (§9) for skills, prompts, extensions, tool sets, guard sets and MCP definitions, including `skills://skillhub/xyz`, with version constraints, inline hash pins and a deterministic **lock file** (§12.3).
- **Secret placeholders** (§10) and literal-secret detection.
- **A handler catalogue** (§12.2) so unknown handlers fail in CI, not at runtime.
