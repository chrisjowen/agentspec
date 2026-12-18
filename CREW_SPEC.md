# crew/v1: Multi-Agent Interaction Specification

Status: draft · internal

This document defines `crew/v1`, a declarative, harness-neutral format for a team of agents in one YAML file, conventionally named `crew.yaml`. It says which agents take part (local `agent/v1` files or remote agents other people run), how they interact (an orchestrator delegating to sub-agents, a committee that discusses and votes, work fanned out in parallel, a generator and a critic, a loop, a person's approval, or any other pattern, and patterns written inside one another), who may see what, which guards and hooks run on the messages between them, and how the crew's result is produced.

`crew/v1` is layered on [`agent/v1`](SPEC.md). An agent file says nothing about the crews it joins: the same agent can be a delegate in one crew and a committee member in another, and it runs unchanged on its own. Everything about the interaction lives in the crew file.

The JSON Schemas [`schema/crew.schema.json`](schema/crew.schema.json) and [`schema/pattern.schema.json`](schema/pattern.schema.json) are the source of truth for the documents' shape. This document adds the rules that JSON Schema cannot express. The reference validator implements both, and the harness adapters in this repository run crews.

## 1. Conventions

The key words MUST, MUST NOT, REQUIRED, SHOULD, SHOULD NOT, MAY and OPTIONAL are to be read as described in RFC 2119 and RFC 8174 when, and only when, they appear in capitals. The terms of `agent/v1` §1 apply, and:

- **Crew file**: a YAML document conforming to this specification.
- **Member**: one participant of a crew, named in the crew file. A **local member** is an `agent/v1` file the runtime runs on a harness; a **remote member** is an agent someone else runs, reached over a protocol.
- **Pattern**: a named, versioned kind of interaction (`orchestrator@1`, `committee@1`), defined by a pattern manifest and run by a pattern runner.
- **Coordinator**: the part of the runtime that runs a crew. Every message between members passes through it.
- **Message**: one envelope (§8) from one party to another. The parties are the members, `coordinator` and `user`.

`crew/v1` keeps every rule of `agent/v1` §1: a conforming runtime MUST reject any crew file a conforming validator rejects, every rule that makes a file invalid is an error, and nothing in an invalid file is loaded.

## 2. Document

A crew file follows `agent/v1` §2: one YAML 1.2 document whose root is a mapping, UTF-8, no duplicate keys, the YAML 1.2 core schema, no merge keys. It MAY start with a `yaml-language-server` comment that points at `crew.schema.json`.

## 3. Top level

```yaml
spec: crew/v1                        # REQUIRED
name: design-review                  # REQUIRED
version: 1.0.0
description: Reviews a design and decides whether it ships.
pattern: committee@1                 # REQUIRED; or pattern://acme/blackboard@1, or file:
members:                             # REQUIRED
  security: { agent: agent://acme/sec-reviewer@1 }
  ux:       { agent: file:./agents/ux.yaml, overrides: { prompt_append: "Focus on onboarding." } }
  research:
    remote:
      protocol: a2a
      card: https://agents.acme.io/research/.well-known/agent-card.json
      auth: { bearer: "${secret:RESEARCH_TOKEN}" }
  chair:    { agent: agent://acme/chair@1, role: chair }
committee:                           # owned by the committee@1 pattern
  rounds: 2
  visibility: blind-until-reveal
  vote: { method: majority, options: [approve, changes, reject] }
  tie_break: chair
outcome: { by: vote, report_by: chair }
limits: { max_rounds: 4, timeout: 15m }
hooks:  { on_round_end: [{ handler: audit-log }] }
guards: { before_message: [{ handler: redact-pii }] }
```

| Key | Type | Required | Section |
| --- | --- | --- | --- |
| `spec` | the string `crew/v1` | yes | §14 |
| `name` | string, `^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$` | yes | |
| `version` | semantic version 2.0.0 string | no | |
| `description` | string | no | |
| `pattern` | pattern reference | yes | §6 |
| `members` | mapping of member name to member, at least one | yes | §4 |
| `outcome` | mapping | no | §9 |
| `limits` | mapping | no | §10 |
| `session` | mapping | no | §10.1 |
| `hooks` | mapping | no | §11 |
| `guards` | mapping | no | §11 |
| `metadata` | mapping | no | `agent/v1` §3.1 |
| `evals` | sequence of eval suite references | no | `agent/v1` §3.2 |
| `secrets` | mapping of secret name to declaration | no | §13 |
| `environment` | mapping of name to declaration | no | §13 |

**Unknown keys are errors.** A top-level key that is not in the table above MUST be rejected unless it is the block the crew's pattern owns (§6.2). The block is validated against the pattern's schema.

`metadata` catalogues a crew exactly as it catalogues an agent (`agent/v1` §3.1). A crew has no `params`, so its starter prompts carry none (`metadata-params`); a UI sends a crew's starter prompt as the run's input. `evals` names eval suites for the crew ([`EVALS_SPEC.md`](EVALS_SPEC.md)), which runtimes ignore and the crew's lock does not list. A pattern manifest (`pattern/v1`) MAY carry `metadata` too (owner, licence, tags), with the same shape; an icon there is presentation only (an `https://` URL).

## 4. Members

`members` maps a member name to a member. A member name MUST match `^[a-z][a-z0-9_-]{0,63}$` and MUST NOT be `coordinator` or `user`, which name the other parties of a message. It is also the name a lead delegates through (§7.1), so it stays short.

Each member is exactly one of:

- **A local member**: `agent:` is a reference to an `agent/v1` file: `agent://<registry>/<name>[@<version>]` or a `file:` reference. The runtime loads, validates and runs it like any agent file, on a harness the host chooses.
- **A remote member**: `remote:` says how to reach an agent someone else runs (§5).

Setting both, or neither, is an error. A member MAY also have:

| Key | Meaning |
| --- | --- |
| `role` | The member's role, for the pattern, e.g. `chair` in a committee. `^[a-z][a-z0-9_-]*$`. |
| `description` | What the member is for, as the lead and other members see it. Defaults to the agent file's `description`, or for a remote A2A member the agent card's, else the member name. |
| `params` | Values for the local member agent's `params` (`agent/v1` §5.1). |
| `overrides.prompt_append` | Text added, after a blank line, to the local member's prompt for this crew. |
| `overrides.visibility` | How much of the crew transcript the member is shown: `transcript` (default: every message it may see), `own` (only messages to or from it) or `none` (only the message it is answering). |
| `overrides.workspace` | Narrows the local member's workspace (`agent/v1` §6.6) for this crew: a `workspace` block whose boundary is intersected with the agent's own. It can only narrow: a path or host is allowed only if both allow it, and `required` in either wins. Its `cwd`, when given, is not part of that intersection: it wins outright over the member's own declared `cwd` (`agent/v1` §6.6). |
| `overrides.limits` | Tighter limits for the local member's session in this crew: the keys of `agent/v1` §7.5 except `on_exceeded`. Each value applies as the smaller of it and the agent's own; a value above the agent's own is an error (`limit-widened`). |

**A remote agent is never changed.** Its prompt, tools, model and guards belong to its owner. A remote member MUST NOT have `params`, `overrides.prompt_append`, `overrides.limits` or `overrides.workspace`; only `overrides.visibility`, which the coordinator applies on its own side, is allowed.

The host provides each local member's workspace root, as it does for a single agent. A crew that binds exposes one `notices` list to the host, carrying every local member's own `best_effort` workspace gaps (`agent/v1` §6.6) and its `overrides.workspace`'s, each pointer naming the member it came from, so a `best_effort` boundary is never advisory without saying so.

A local member's agent file is a complete, independent agent. Its own hooks and guards (`agent/v1` §7) run as they would anywhere: its session events when its session starts and ends, its turn events around every message it answers, and its tool events inside the harness.

## 5. Remote agents

A remote agent is reached over one of three protocols. The same `remote:` block is used by a remote member and, without a crew, by an `agent/v1` tool of `type: agent` (`agent/v1` §6.1).

| `protocol` | Keys | What the runtime does |
| --- | --- | --- |
| `a2a` | `card` (REQUIRED, the agent card URL) | Fetches the [A2A](https://a2a-protocol.org) agent card when the crew is loaded, then sends each message with JSON-RPC `message/send` to the card's `url`, keeping the A2A `contextId` for the length of one run. When the card advertises `capabilities.streaming`, the runtime MAY use `message/stream`. |
| `mcp` | `url` (REQUIRED, a Streamable HTTP MCP endpoint), `tool` (REQUIRED) | Connects when the crew is loaded and calls the one MCP tool per message, putting the message in the tool's only required string argument, or else in the first of `prompt`, `input`, `task`, `query`, `question`, `message` and `text` it has. A tool with no such argument is a load-time error. |
| `http` | `url` (REQUIRED) | POSTs `{ "input": <message>, "context_id": <id or null> }` as JSON per message and reads `{ "output": <text>, "context_id"?: <id> }`, or the body as text when the response is not JSON. |

All three also take `auth.bearer` (sent as `Authorization: Bearer <value>`), `headers` (a string map) and `timeout` (a duration such as `30s`, applied to each call).

- Credentials MUST be secret placeholders (§13). `auth.bearer` MUST consist only of `${secret:NAME}` placeholders.
- What the remote side supports is read from the remote side where the protocol says so: for A2A, the agent card's `capabilities.streaming` and `defaultOutputModes`. A remote member is never assumed to support more than it says. None of the three protocols here has a way to advertise concurrent sessions over one connection, so a remote member's `parallel_sessions` (§12) is always `false`.
- The runtime's guards apply only at the boundary: what the coordinator sends to the remote agent (`before_message`), what it accepts back (`after_message`), the limits and the timeout. Nothing in a crew file reaches inside a remote agent.
- A remote endpoint is a service, not a part: it has no version or content hash, and it is not recorded in the lock file (§12).

## 6. Patterns

### 6.1 Referencing a pattern

`pattern` is a reference (`agent/v1` §9) of kind `pattern`, a bare reference resolved against the runtime's default registry (`committee@1`), or a `file:` reference. The pattern part is a manifest (§6.2). A pattern that does not resolve makes the crew file invalid.

This repository's sample registry holds the standard patterns (§7): [`orchestrator@1`](registry/pattern/crewcompose/orchestrator/1.0.0/pattern.yaml), [`committee@1`](registry/pattern/crewcompose/committee/1.0.0/pattern.yaml), [`parallel@1`](registry/pattern/crewcompose/parallel/1.0.0/pattern.yaml), [`hierarchy@1`](registry/pattern/crewcompose/hierarchy/1.0.0/pattern.yaml), [`review@1`](registry/pattern/crewcompose/review/1.0.0/pattern.yaml), [`loop@1`](registry/pattern/crewcompose/loop/1.0.0/pattern.yaml) and [`human@1`](registry/pattern/crewcompose/human/1.0.0/pattern.yaml).

### 6.2 Pattern manifests

A pattern part is a manifest document (`pattern.yaml`, `pattern.yml` or `pattern.json` in a directory part, or the file itself) conforming to [`schema/pattern.schema.json`](schema/pattern.schema.json):

```yaml
spec: pattern/v1
id: committee                     # MUST equal the reference's name
version: 1.0.0                    # MUST equal the resolved version
description: A virtual committee that discusses, then votes.
block: committee                  # the top-level crew key this pattern owns
required: false                   # whether a crew must have the block
schema: { type: object }          # JSON Schema (draft 2020-12) of the block
member_fields: [voters]           # block fields (or JSON Pointers) whose values must name members
pattern_fields: []                # JSON Pointers where a nested pattern may be written (§6.4)
requires: []                      # capabilities every member must have (§12)
outcomes: [vote, last, judge]     # outcome.by values supported; the first is the default
events: []                        # crew events this pattern adds (§11)
```

Rules:

- `block` MUST match `^[a-z][a-z0-9_]*$` and MUST NOT be a core key (§3). The crew's block of that key is validated against `schema`; a required block that is missing is an error.
- Each value at a place listed in `member_fields` (a string, or a list of strings) MUST name a member of the crew. A place is a field name of the block, or a JSON Pointer into the block in which a `*` segment stands for every item of a list or every value of a mapping (`/branches/*/run`).
- `pattern_fields` lists JSON Pointers (with `*`) where a nested pattern may be written (§6.4). A string at such a place is not a nested pattern; a pattern usually lists the place in `member_fields` too, so it takes a member or a pattern.
- `outcome.by` (§9) MUST be one of `outcomes`.
- `requires` lists capabilities (§12) that every member must have, whatever the block says.
- Event names MUST match `^[a-z][a-z0-9_]*$`. A pattern that adds an event documents when it fires and what a `deny` means.

### 6.3 Pattern strategies and pattern packages

A manifest describes a pattern; a **strategy** (a runner) implements it. A runtime registers a strategy for a pattern's `id` and major version. Loading a crew whose pattern, or any pattern nested in its block, has no registered strategy MUST fail. A strategy uses only what the coordinator gives it: member sessions, messages through the coordinator (§8), crew events (§11) and nested patterns (§6.4). It never drives a harness directly, so a new pattern needs no change to the core or to any adapter.

A strategy MAY use a harness's native feature (for example a harness's own sub-agents for `orchestrator@1`) when every member it applies to supports it, and coordinates the members itself otherwise. Either way the observable behaviour is the same: the same messages, the same events, the same guards.

The runtimes in this repository keep only the strategy interface, the registry and the shared pieces in their core; every pattern, the standard ones included, is a **pattern package** of its own, so installing a package adds its pattern:

| | TypeScript | Python |
| --- | --- | --- |
| Package | `@crewcompose/pattern-<id>`, exporting `pattern` | `crewcompose-pattern-<id>`, module `crewcompose_pattern_<id>` |
| Found by | `createCrew`, which imports the package by that name when a crew uses `<id>@<major>`; or `import '@crewcompose/pattern-<id>/register'` | `create_crew`, through the `crewcompose.patterns` entry point named `<id>` |
| Registered by hand | `standardPatterns().register(strategy)` | `standard_patterns().register(strategy)` |

When no strategy is registered or installed, the load-time error names the package to install. The crew/v2 crew pattern `supervisor@1` is the package `@crewcompose/pattern-supervisor` (its `workflowPattern` export), found the same way by `createWorkflowCrew`.

### 6.4 Composition: nested patterns

A pattern can take another pattern wherever its manifest's `pattern_fields` say: the nested pattern is written as a mapping with a `pattern` reference and that pattern's own block, exactly as at the top level of a crew file.

```yaml
pattern: loop@1
loop:
  max_iterations: 3
  until: { decision: pass }
  body:                        # a pattern_fields place: a member's name, or a nested pattern
    pattern: review@1
    review: { generator: writer, critic: editor }
```

- A nested pattern MUST resolve, and its mapping MUST NOT have keys other than `pattern` and its block. Its block is validated as the crew's own is (schema, `member_fields`, its own `pattern_fields`), at any depth.
- Its `requires` apply to every member, its events are crew events (§11), and its strategy's load-time checks run as the crew's pattern's do.
- A nested pattern runs on the input the outer pattern gives it, in a scope of its own: it opens its own member sessions, which end when it ends. It shares the run's transcript, limits, budget, guards and hooks, so every message is guarded, recorded and bounded as any other.
- Its outcome (answer, decision, outputs) is the outer pattern's to use; the crew's `outcome` (§9) applies only to the crew's own pattern.
- The lock records every nested pattern reference (§13).

## 7. The standard patterns

### 7.1 `orchestrator@1`

One member, the **lead**, plans the work and delegates tasks to the others.

| Key | Meaning |
| --- | --- |
| `lead` | REQUIRED. The member that plans and delegates. It MUST be a local member. |
| `delegates` | The members the lead may delegate to. Default: every other member. The lead cannot delegate to itself. |
| `mode` | `auto` (default), `native` or `coordinated`. |
| `max_delegations` | Delegations allowed in one run. Further delegations are refused and the lead is told why. |

The user's input is the first message, from `user` to the lead. The lead answers it; that answer is the outcome `lead` (the default). The lead delegates through one tool per delegate, named after the delegate and taking `prompt`, the task. Each delegation is a message from the lead to the delegate through the coordinator, and the delegate's answer is the tool's result. A delegate sees only the task the lead wrote.

- **Native**: when the lead's harness has native sub-agents and a local delegate runs on the same harness, uses no MCP servers or skills, and has no `read: auto`/`write: auto` memory or `search: auto` knowledge source, the delegate runs as one of the harness's own sub-agents (Deep Agents' `task` tool, the Claude Agent SDK's `agents`). The harness's delegation is still reported under the delegate's name and still passes through the coordinator, so the lead's tool guards, the crew's message guards and the delegate's own turn events run exactly as on the coordinated path. A native sub-agent runs the harness's own model turn by turn, with no hook into it before or after the call to recall or extract through; a delegate whose memory or knowledge reads or writes automatically is never delegated to natively, so that recall and extraction never silently stop happening.
- **Coordinated**: every other delegate, including every remote member, is a tool the coordinator gives the lead.

`mode: auto` is native wherever it can be. `mode: native` requires it: a local delegate that cannot run natively makes the crew fail at load time. `mode: coordinated` never uses native sub-agents. A local delegate with its own limits (`agent/v1` §7.5, including its own or an override's `budget_usd`) cannot run natively on a harness that does not report a native sub-agent's own usage separately (`delegate_usage_reporting`, §12): `mode: auto` falls back to coordinated for it, `mode: native` fails the crew at load time instead, naming the delegate and telling the author to use `mode: coordinated`.

### 7.2 `committee@1`

A virtual committee: voters discuss a question in rounds, then vote.

| Key | Meaning |
| --- | --- |
| `rounds` | Discussion rounds before the vote. Default 1. It MUST NOT exceed `limits.max_rounds`. |
| `visibility` | `open` (default): voters speak in turn, and each is shown what the others said earlier in the round. `blind-until-reveal`: within a round no voter is shown another's position; positions are revealed when the round ends. |
| `voters` | The members who take part and vote. Default: every member except the chair. |
| `vote` | `options` (REQUIRED, two or more) and `method`: `majority` (default; more than half of the votes), `plurality` (most votes) or `unanimous`. |
| `tie_break` | `chair` (the member whose `role` is `chair` picks among the leading options) or `none` (default). |
| `parallel` | Ask the voters of a round at the same time. Every voter MUST then have `parallel_sessions` (§12). |

Each round the coordinator sends each voter the input and the positions its visibility allows, and records the voter's answer as its position; `on_round_end` fires after each round. Then `before_vote` fires and each voter is asked for one of the options; a reply that names none is an abstention. The method decides; when it decides nothing, `tie_break: chair` asks the chair. A committee has at most one chair, and `tie_break: chair` needs one. `outcome.by: vote` (the default) needs `vote`.

### 7.3 `parallel@1`

Fan-out and gather: the branches work on the input at the same time, each result is kept under its own key, then they are gathered.

| Key | Meaning |
| --- | --- |
| `branches` | REQUIRED, two or more. Each has `key` (REQUIRED, unique: the output key its result is kept under), `run` (REQUIRED: a member, or a nested pattern, §6.4) and `task` (instructions sent ahead of the input). |
| `gather` | `member: <name>` (the member is sent the input and every result by key; its answer is the crew's) or `reducer: concat \| json` (each result under a heading with its key, or a JSON object of key to result). Default `reducer: concat`. |

Every member a branch may message MUST have `parallel_sessions` (§12): a member's branch, or every member for a nested pattern. A member runs at most one branch. The result's `outputs` hold each branch's result by key; `outcome.by` is `answer` (the gathered result, the default), `last` or `judge`.

### 7.4 `hierarchy@1`

Hierarchical task decomposition: the user's input goes to the root manager, which breaks the work down and delegates parts to its reports; a report that manages others delegates further.

| Key | Meaning |
| --- | --- |
| `root` | REQUIRED. The manager the input goes to. Its answer is the outcome `lead` (the default). |
| `managers` | REQUIRED. A list of `{ member, reports }`: who may delegate to whom. Every manager MUST be a local member; a member has at most one manager; the tree has no cycles and every manager is under the root. |
| `max_depth` | Levels of delegation below the root the tree may have. Default 3; a deeper tree fails at load time. |
| `max_delegations` | Delegations allowed in one run across the tree. Further ones are refused and the manager is told why. |

Each manager is given one delegate tool per report, as `orchestrator@1`'s coordinated path (§7.1): every delegation is a message from the manager to the report through the coordinator.

### 7.5 `review@1`

Generate and review: a generator drafts an answer, a critic reviews the draft.

| Key | Meaning |
| --- | --- |
| `generator` | REQUIRED. A member, or a nested pattern. |
| `critic` | REQUIRED. A member is asked to put `pass` or `fail` (or one of `passes`) alone on its first line, then its feedback; a nested pattern's decision, or else the `verdict` field of a critic that declares an `output` (`agent/v1` §5.4), or else the first verdict its answer names, is its verdict. |
| `criteria` | What the critic checks the draft against. |
| `passes` | The verdicts that pass the draft, for a nested critic with options of its own (a committee's `approve`). Default `[pass]`. |

The outcome's answer is the draft, its decision `pass` or `fail`, and its `outputs` hold `draft` and `review` (the critique). Written as the body of `loop@1`, it revises until the critic passes the draft.

### 7.6 `loop@1`

Iterative refinement: the body runs again and again, each time shown its previous result, until the result meets the bar.

| Key | Meaning |
| --- | --- |
| `body` | REQUIRED. A member, or a nested pattern. |
| `max_iterations` | REQUIRED. Iterations at most. It MUST NOT exceed `limits.max_rounds`. |
| `until` | The bar, one of: `decision` (the body's decision, such as `review@1`'s `pass`) or `says` (a word that, alone on the first line of the body's answer, meets it: the body escalates by saying it; a body member that declares an `output` with a `verdict` or `decision` field is read from that field instead). |

The first iteration's input is the crew's input; each later one adds the previous result and the outputs kept with it (such as the critique). After each iteration `on_iteration_end` fires with the iteration, the decision and whether the bar was met; a guard that denies it escalates: the loop ends there, as when the bar is met. The outcome is the last iteration's, with `outputs.iterations`; when `until` is given and never met, its status is `no-decision`.

### 7.7 `human@1`

Human in the loop: the body prepares a result and the run pauses until it is approved, decided as a `crew/v2` gate ([`WORKFLOW_SPEC.md`](WORKFLOW_SPEC.md) §8).

| Key | Meaning |
| --- | --- |
| `body` | REQUIRED. A member, or a nested pattern. |
| `question` | What the approver is asked, shown with the result. Default "Approve this result?". |
| `by` | Deciders, asked in order: `handler:<name>` (a gate handler the host registers) or `human` (the host's human channel), which MUST be last. A decider that answers `ask` passes the decision on; when every decider asks, the result is denied. Default `[human]`. |
| `max_fixes` | Times a `fix` sends the body back with the instructions. Default 1. |
| `then` | Runs on the approved result (a member, or a nested pattern); its answer is the crew's. |

`approve` continues; `fix` runs the body again with the instructions and its previous result; `deny`, or a `fix` past `max_fixes`, ends the run with status `no-decision`. The outcome's decision is the verdict and `outputs.proposal` the result put to the approver. The request's `id` is stable per run and visit. After each decision `on_approval` fires; a guard that denies it turns the decision into `deny`. A runtime MUST refuse, at load time, a crew whose `human@1` asks a person when the host gave it no human channel, and a `handler:` decider that is not registered.

### 7.8 Agent Development Kit patterns

The multi-agent patterns of Google's [Agent Development Kit](https://adk.dev/workflows/patterns/) map onto these:

| ADK pattern | Crew Compose |
| --- | --- |
| Coordinator/Dispatcher | `orchestrator@1` |
| Sequential Pipeline | `pipeline@1`, the `crew/v2` workflow pattern ([`WORKFLOW_SPEC.md`](WORKFLOW_SPEC.md) §7) |
| Parallel Fan-Out and Gather | `parallel@1` (results to distinct `outputs` keys) |
| Hierarchical Task Decomposition | `hierarchy@1` |
| Generate and Review | `review@1` |
| Iterative Refinement | `loop@1` (`max_iterations`; escalation by `until` or an `on_iteration_end` guard), usually around `review@1` |
| Human-in-the-Loop | `human@1` (crew/v2 gate semantics) |

## 8. Messages

Every message between crew parties is an envelope that passes through the coordinator:

| Field | Meaning |
| --- | --- |
| `id` | Unique within the run. |
| `from`, `to` | A member name, `coordinator` or `user`. |
| `visibility` | `crew` (members may be shown it in their transcript) or `private` (only its sender and recipient). |
| `round` | The pattern's round, when it has rounds. |
| `content` | The text. |
| `attachments` | Files sent with the message: name, media type and content (text for `text/*`, base64 otherwise). |
| `reply_to` | The message this one answers. |

For each message the coordinator, in order: enforces the limits (§10); runs `before_message`; records the message in the run's transcript; starts the recipient's session if it has none yet; delivers the message and waits for the answer; runs `after_message` on the answer; records the answer. A member's own guards (its `before_turn` and `before_response`) can also refuse a message or withhold an answer. Whoever sent a message that was refused or whose answer was withheld is told so, with the reason.

A member that declares an `output` (`agent/v1` §5.4) answers with its text and its validated value; a remote member's structured result (§5) is its value too. The value travels with the answer, patterns may read typed fields from it (`review@1`, `loop@1`), and a runtime that streams a run streams it as an `output` event, and a `ui@1` tree as a `ui` event (`agent/v1` §8.3), before the answer. An answer that never matched the member's declared output (`output-invalid`) is withheld like any other, with that reason. A member run as a harness's native sub-agent cannot be asked again, so its answer is validated once.

A member receives a message's attachments as file parts after its text, in order, so they are held to its `io.input` (agent/v1 §5.5) like any other turn; the file parts of its answer come back as the reply's attachments. A pattern can so pass an image from one member to another.

`crew/v1` defines coordinated messaging only: members never address each other directly, so every message is guarded, recorded and bounded. A pattern in which members message each other freely is a pattern like any other, built on the same coordinator.

## 9. Outcome

`outcome.by` says how the crew's result is produced; the default is the first of the pattern's `outcomes`.

| `by` | The result |
| --- | --- |
| `lead` | The lead's answer to the user's input. |
| `answer` | The pattern's own answer: the gathered, reviewed, refined or approved result. |
| `vote` | The winning option, or no decision. |
| `last` | The last answer any member gave. |
| `judge:<member>` | The coordinator sends the named member the input and the transcript and asks it for the crew's answer. |

`outcome.report_by` names a member who then writes the final text from the input, the result so far, any decision and the transcript. Every member name in `outcome` MUST name a member.

A run's result has a status (`ok`, or `no-decision` when a vote decided nothing or was stopped, a loop never met its bar, or an approval was denied), the text, the decision and votes when there were any, the `outputs` the pattern kept under distinct keys, the transcript and the cost members reported.

## 10. Limits

| Key | Effect |
| --- | --- |
| `max_rounds` | Upper bound on a pattern's rounds; a crew that asks for more fails at load time. |
| `max_messages` | Messages allowed in one run. Further messages are refused. |
| `timeout` | A duration for one run. A run past it stops, every session it started is ended, and the run fails. |
| `budget_usd` | Spend allowed in one run. Further messages are refused once the members' reported cost reaches it. Every member MUST have `cost_reporting` (§12). |

Crew limits bound the whole run; a member agent's own limits (`agent/v1` §7.5), tightened by `overrides.limits`, bound each of its sessions inside it. Both apply, and the stricter wins. A member turn that trips one of its limits answers its message with the status `limit-exceeded`, and the sender is told so like any refused message. A model switch inside a member's session (`agent/v1` §5.6) is recorded on its turn, and the coordinator records it on the member's answer in the transcript. What a message cost counts against `budget_usd` even when the answer was withheld.

A native sub-agent's own spend is already part of the lead's own reported turn cost, which the lead's own message already counts against `budget_usd`: a native delegation's answer never adds its cost a second time. When the lead's harness can attribute a native delegate's own usage separately (`delegate_usage_reporting`, §12), that usage is reported informationally on the delegation, never added to the run's cost on top of the lead's own.

### 10.1 Sessions and memory

`session` takes the keys of an agent's `session` block (`agent/v1` §6.9): `durable: true` requires the runtime to keep every local member's session in a durable session store, and a runtime MUST refuse to run the crew on one that is not. A member whose own agent file asks for durable sessions is held to the same rule. A crew instance links its members' sessions: in the reference runtime a member's session id is `<run id>:<member>`. A member's stored session records the crew's `session.retention` when the member's agent file sets none; a member's own `session.retention` takes precedence. A delegate run as a native sub-agent is persisted like a coordinated member: its session is created in the same SessionStore, each delegation is stored as a turn whose input is the task, and its `on_session_start`/`on_session_end` carry `resumed: false`.

A member's `crew`-scoped memory (`agent/v1` §6.7.1) is bound to the crew run, so the members of one run share it, and no run sees another's. It gives members shared notes without free peer messaging: messages stay coordinated by the pattern (§8), and every read and write still passes the member's own `before_memory_write` and `after_recall` guards.

## 11. Hooks and guards

Crew hooks and guards work like `agent/v1` §7: hooks observe, guards return `allow`, `deny` or `ask`; guards run in written order, the first `deny` is final, one `ask` is resolved for all asking guards, a guard that fails denies, and hooks see the final verdict. Their entries are handler entries (`handler`, `with`, `match`); handler names are checked against the runtime's catalogue like any other.

| Event | When | Effect of a guard's `deny` |
| --- | --- | --- |
| `on_crew_start` | A run is about to start. | The run does not start. |
| `before_message` | A message is about to be delivered. | It is not delivered; the sender is told it was denied. |
| `after_message` | A member has answered a message. | The answer is withheld from the sender and the transcript. |
| `on_round_end` | A pattern's round has ended. | No further rounds run. |
| `before_vote` | A vote is about to be taken. | No vote is taken; there is no decision. |
| `on_crew_end` | The run has ended. | Recorded only. |

Patterns MAY add events (§6.2): `loop@1` adds `on_iteration_end` and `human@1` adds `on_approval`. An event name that is neither in this table nor added by the crew's pattern or a pattern nested in it MUST be rejected.

`match` narrows an entry to messages by party: `from` and `to`, each a glob or a sequence of globs as in `agent/v1` §7.3. `before_message` matches the message; `after_message` matches the answer, whose `from` is the member that answered. An entry whose `match` names something its event does not involve does not run.

## 12. Capabilities

A harness adapter declares what it can do for a crew, and a remote member's capabilities are read from the remote side (§5):

| Capability | Meaning |
| --- | --- |
| `native_subagents` | Runs crew delegates as the harness's own sub-agents. |
| `parallel_sessions` | Runs several sessions at once. |
| `structured_output` | Returns output that follows a JSON Schema: a local harness that carries `agent/v1` `output` (natively or emulated, §5.4), or a remote agent whose A2A card lists `application/json` in `defaultOutputModes`. |
| `streaming` | Streams an answer as it is produced. |
| `cost_reporting` | Reports what each turn cost. |
| `delegate_usage_reporting` | Attributes a native sub-agent's own usage separately from the lead's total turn (informational only: never double-counted against `budget_usd`, §10). Without it, a native delegate's own usage is unknown, never `0`, and a local delegate with its own limits cannot run natively (§7.1). |

**Unsupported means refused, at load time.** When a crew needs a capability a member lacks (because the pattern's manifest `requires` it, because the block asks for it, such as `committee.parallel` or `orchestrator.mode: native`, or because of `limits.budget_usd`), the runtime MUST refuse to load the crew, naming each member and capability. It MUST NOT degrade silently, for example by running a parallel committee one voter at a time.

**`native_subagents` and declared output.** A member run as the lead's harness's own native sub-agent (`native_subagents`) always produces its declared output through the emulated `respond` tool (§5.4), even when its own adapter declares `output.json`/`output.ui` native: the native-sub-agent interception point carries only text back to the lead, with no channel for a native structured value. The runtime MUST NOT drop or withhold the member's answer because of this; it validates the `respond` tool's value as it would any other declared output.

## 13. References, lock and secrets

The reference syntax, versions, integrity pins and `file:` containment are those of `agent/v1` §9, with two more kinds:

| Field | Accepted references |
| --- | --- |
| `pattern` | `pattern://`, bare, `file:` |
| `members.<name>.agent` | `agent://`, `file:` |

An `agent://` part is a directory holding `config.yaml`, an agent file, and, when it has references of its own, its `config.lock`. A local member's agent file is an agent file in its own right, validated and locked separately, as `agent/v1` §12 says of sub-agents.

Resolving a crew file writes `crew.lock` next to `crew.yaml`, in the format of `agent/v1` §12.3 with `"spec": "crew/v1"`. It records the pattern, every nested pattern (§6.4) and every local member's agent reference; remote endpoints are not recorded (§5).

Crew files MUST NOT contain secrets. The rules of `agent/v1` §10 apply to the whole file, and to remote agents' `headers` as they do to MCP `headers`; `auth.bearer` MUST consist only of placeholders.

A crew file MAY declare the secrets and environment values it uses itself (remote members' `auth` and `headers`, its own handlers) with `secrets` and `environment` blocks, under the rules of `agent/v1` §10.1 and §10.2; `used_by` names `members.<member>` and `handlers.<handler>`. A crew's *effective* set is its own plus every local member's, through their agent files and their sub-agents: what a host must provision to run it. `crewcompose secrets crew.yaml` prints it, each user named through the member that brings it in (`members.lead > mcp.github`). Remote members' `auth` secrets are the crew's. The runtime resolves the whole effective set before `on_crew_start` and refuses with every missing name at once (`secret-missing`).

## 14. Versioning

`spec: crew/v1` names the schema and its major version; changes within `crew/v1` are additive only, as in `agent/v1` §11. Pattern manifests (`pattern/v1`) are versioned the same way. A pattern's own major version (`committee@1`) is independent: a change to what a pattern's block means or how its runner behaves requires a new major version of the pattern.

[`crew/v2`](WORKFLOW_SPEC.md) is the next major version, for crews that run for a long time (triggers, templates, commands, workflows, gates and durable state); a `crew/v1` file keeps its meaning.

`crew/v1` added one thing to `agent/v1`, as an additive minor change: a `type: agent` tool may name a remote agent with `remote:` (§5) instead of a sub-agent file with `ref:`.

Catalogue `metadata` and `evals` (`agent/v1` §3.1 and §3.2) were added to `crew/v1` and `metadata` to `pattern/v1` as additive minor changes. Nested patterns (§6.4), `pattern_fields` and JSON Pointer `member_fields` in pattern manifests, the `answer` outcome, and a member's `overrides.limits` (§4) were added to `crew/v1` and `pattern/v1` as additive minor changes; every crew file valid before keeps its meaning. So were `overrides.workspace` (§4) and the `secrets` and `environment` blocks (§13), with `agent/v1`'s workspace and declared secrets.

## 15. Validation

A conforming validator MUST check, for one crew file:

1. YAML well-formedness and duplicate keys (§2).
2. The crew JSON Schema (`crew.schema.json`).
3. Reference syntax, kind-per-field and `file:` containment and existence (§13).
4. Exactly one of `agent` and `remote` per member, reserved member names, no `params`, `prompt_append`, `limits` or `workspace` override on a remote member, when it can read a local member's agent file, no `overrides.limits` value above the agent's own, and each `overrides.workspace` as `agent/v1` §6.6 checks a workspace (§4).
5. The pattern resolves to a valid manifest; its block against its schema; unknown top-level keys (§3, §6.2).
6. Member names in the pattern's `member_fields` and in `outcome`, and `outcome.by` against the pattern's `outcomes` (§6.2, §9).
7. Every nested pattern (§6.4): its reference, its keys, and checks 5 and 6 on its block, at any depth.
8. Event names against the crew events plus the events of the pattern and every nested pattern (§11).
9. When the runtime supplies a handler catalogue: handler names, hook/guard kind and `with:` schemas.
10. Secrets, and declared secrets and environment (§13).
11. Catalogue metadata and eval suites, as for agents (`agent/v1` §12.1, checks 11 and 12).

The reference validator reports the codes of `agent/v1` §12.1 and these:

| Code | Meaning |
| --- | --- |
| `pattern-unresolved` | The pattern reference, or a nested one, did not resolve. |
| `pattern-invalid` | Bad pattern manifest, id or version mismatch, a block that claims a core key, or a block schema that does not compile. |
| `pattern-block` | The block (or a nested pattern's) fails its schema, a required block is missing, or `outcome.by` is not one the pattern supports. |
| `unknown-member` | A member name in the pattern's block, a nested pattern's block or `outcome` that the crew does not define. |
| `member-override` | `params`, `overrides.prompt_append`, `overrides.limits` or `overrides.workspace` on a remote member. |
| `limit-widened` | An `overrides.limits` value above the member agent's own limit. |

A runtime additionally refuses, when it loads a crew: a pattern or nested pattern with no registered strategy (naming the pattern package to install), a member it cannot bind (an unknown handler, a missing tool implementation or secret, a part the member's harness cannot carry, a workspace it cannot enforce), a remote member it cannot reach, a missing capability (§12), and a block the runner cannot run (for example `tie_break: chair` without a chair).

## 16. Security considerations

- **Coordinated by default.** Every message passes the coordinator, so every message is guarded, recorded and bounded by the limits.
- **Remote agents at arm's length.** A crew file cannot change a remote agent; what crosses the boundary is guarded on our side, and credentials come from the runtime's secret store.
- **Fail closed.** Unknown keys, members, events, handlers and patterns are errors; missing capabilities fail at load time; guard failures deny.
- **Supply chain.** Patterns and registry agents are pinned by version and hash in the lock file.

## Appendix A. Why a separate specification

Teams of agents could have been described inside `agent/v1`, by giving an agent interaction fields. That would tie every agent to the crews it is used in, and an agent file would no longer read, run and test on its own. Keeping the interaction in its own layer means:

- an agent file is the same everywhere, and a crew references it;
- a remote agent, whose internals are not ours to describe, takes part on the same terms as a local one;
- new kinds of interaction are new patterns, versioned and validated like any other part, not changes to either specification.

`crew/v1` coordinates every message (§8). Free peer-to-peer messaging between members was left out of the core: it is harder to guard, to replay and to bound, and it can be offered later as a pattern.
