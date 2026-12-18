# crew/v2: Workflows Specification

Status: draft · internal · the subset of [issue #4](https://github.com/chrisjowen/crewcompose/issues/4) a Firstmate-like supervisor needs

This document defines `crew/v2`, the layer that turns a crew into a long-running system: **triggers** that wake it (a schedule, a message), **templates** (dynamic members, one instance per key), **commands** (real CLI processes with declared arguments and output parsing, never shell strings), **workflows** (stage graphs with polling, retries, routes, gates and `finally` steps), **gates** decided by handlers, agents, commands or a person, a crew **pattern** that decides what the crew does when it wakes (`supervisor@1`), and **durable state**. Everything bespoke, such as an escalation rule, lives in a named handler the runtime registers; the file only names it.

`crew/v2` builds on [`agent/v1`](SPEC.md) and [`crew/v1`](CREW_SPEC.md): members, remote agents, references, the lock file, named handlers, guards and hooks, and secrets all work as they do there. The JSON Schema [`schema/crew-v2.schema.json`](schema/crew-v2.schema.json) is the source of truth for the document's shape; this document adds the rules JSON Schema cannot express. The TypeScript validator (`packages/ts/crewcompose`) implements both, and the TypeScript adapter core (`packages/ts/adapter`) runs crew/v2 crews. [`examples/firstmate`](examples/firstmate) is the reference example: an always-on supervisor driving `tasks-axi`, `treehouse`, `no-mistakes` and `gh`.

## 1. Conventions

The key words MUST, MUST NOT, REQUIRED, SHOULD, SHOULD NOT, MAY and OPTIONAL are to be read as described in RFC 2119 and RFC 8174 when, and only when, they appear in capitals. The terms of `agent/v1` §1 and `crew/v1` §1 apply, and:

- **Instance**: one run of a workflow, identified by the workflow's name and a **key** (for example the task id). There is at most one instance per workflow and key.
- **Step**: one thing an instance does: run a command, message a member or a template instance, run another workflow, or decide a gate.
- **Binding**: a step's value kept under a name (`as:`) for later templates and conditions.
- **Runtime**: what runs the crew: the coordinator of `crew/v1`, plus the scheduler, the state store and the processes it starts.

Every rule of `crew/v1` §1 holds: a conforming runtime MUST reject any crew file a conforming validator rejects, and nothing in an invalid file is loaded.

## 2. Document and top level

A crew/v2 file follows `agent/v1` §2 (one YAML 1.2 document, a mapping, no duplicate keys, no merge keys).

```yaml
spec: crew/v2                        # REQUIRED
name: firstmate                      # REQUIRED
pattern: supervisor@1                # REQUIRED: what the crew does when it wakes
params: { repo: { type: string } }   # typed values the host supplies
members:   { mate:   { agent: file:./agents/mate.yaml } }
templates: { worker: { agent: file:./agents/worker.yaml, max: 2, isolation: worktree } }
triggers:  [{ id: tick, on: schedule, every: 1m }]
commands:  { worktree: { run: treehouse, args: [get, --lease, --json], output: json } }
workflows: { ship: { stages: [{ id: isolate, do: command:worktree, as: worktree }] } }   # REQUIRED
supervisor: { intake: { do: command:backlog, items: tasks }, dispatch: { start: workflow:ship, key: "{{item.id}}" } }
state:  { durable: true }
limits: { max_in_flight: 2, budget_usd: 15 }
hooks:  { on_stage_end: [{ handler: status-log }] }
guards: { before_command: [{ handler: allow-commands, with: { allow: [treehouse] } }] }
```

| Key | Type | Required | Section |
| --- | --- | --- | --- |
| `spec` | the string `crew/v2` | yes | §15 |
| `name` | string, `^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$` | yes | |
| `version` | semantic version 2.0.0 string | no | |
| `description` | string | no | |
| `pattern` | pattern reference | yes | §10 |
| `params` | mapping of name to JSON Schema | no | §3 |
| `members` | mapping of member name to member | no | §4 |
| `templates` | mapping of template name to template | no | §4 |
| `triggers` | sequence of triggers | no | §5 |
| `commands` | mapping of command name to command | no | §6 |
| `workflows` | mapping of workflow name to workflow, at least one | yes | §7 |
| `state` | mapping | no | §11 |
| `session` | mapping | no | §11 |
| `limits` | mapping | no | §13 |
| `hooks`, `guards` | mappings of event to handler entries | no | §12 |
| `metadata` | mapping | no | `agent/v1` §3.1 |
| `evals` | sequence of eval suite references | no | `agent/v1` §3.2 |
| `secrets`, `environment` | mappings of name to declaration | no | §14 |

A top-level key that is not in this table MUST be rejected unless it is the block the crew's pattern owns (§10). `metadata` and `evals` are those of `agent/v1` §3.1 and §3.2: starter prompts' `params` are validated against the crew's `params`, a UI delivers a starter prompt as a `message` trigger, and eval cases start a workflow instance with doubled commands and scripted gates ([`EVALS_SPEC.md`](EVALS_SPEC.md)). Names of params, commands, workflows, stages, gates, triggers and bindings match `^[a-z][a-z0-9_-]{0,63}$`.

## 3. Params

`params` declares the values the host supplies when it starts the crew, each a JSON Schema (as `agent/v1` §5.1). Templates read them as `{{params.<name>}}`. A param's `default` applies when the host gives none. Params are how a crew file stays free of machine-specific paths: the Firstmate example takes its home, repository checkout, worktree pool and backlog file as params.

## 4. Members and templates

`members` is `crew/v1` §4 unchanged, plus `commands`: a list of declared commands (§6) the member may call as tools. A member is long-lived: one session per workflow instance that messages it.

`templates` are **dynamic members**: an agent file the runtime instantiates once per key, for example one worker per task.

| Key | Meaning |
| --- | --- |
| `agent` | REQUIRED. `agent://` or `file:` reference to an `agent/v1` file. |
| `description` | What the template is for. Default: the agent's description. |
| `max` | Instances that may run at once. A step that would start one more waits for a free slot. |
| `isolation` | A hint to the host: `none` (default), `process`, or `worktree` (each instance works in its own checkout, given by the step's `cwd`). |
| `params`, `overrides.prompt_append`, `overrides.limits`, `overrides.workspace` | As for a local member (`crew/v1` §4): `overrides.limits` tightens the agent's limits for every instance. With `isolation: worktree`, an instance's workspace root is the step's `cwd`. |
| `commands` | Declared commands the instance may call as tools. |

An instance is started by the first `template:` step for its key (default: the workflow instance's key), receives every later `template:` step for that key in the same workflow instance (so a second message, such as review findings to fix, continues the same conversation), and is stopped when that workflow instance ends. A template and a member MUST NOT share a name, and neither may be `coordinator` or `user`.

## 5. Triggers

A trigger wakes the crew.

| Key | Meaning |
| --- | --- |
| `id` | REQUIRED. Unique among the triggers. |
| `on` | REQUIRED. `schedule` or `message`. |
| `every` | `schedule`: REQUIRED. How often it fires, a duration (`30s`, `1m`, `2h`). |
| `immediately` | `schedule`: also fire once when the crew starts. Default `true`. |
| `from` | `message`: the senders it accepts, as globs (`agent/v1` §7.3). Default every sender. |
| `start` | `workflow:<name>`: the workflow the trigger starts. Without it, the trigger wakes the crew's pattern (§10). |
| `input` | With `start`: the workflow's input, strings as templates over `{{trigger}}` and `{{params}}`. Default the trigger's payload. |

A schedule trigger's payload is `{ id, at }`; a message trigger's is `{ id, from, text, data }`, where `data` is anything structured the sender attached. Each firing runs `on_trigger` first; a guard that denies it drops that firing. Webhook, event and status triggers (issue #4 §1) are not part of this subset; a later minor version adds them.

## 6. Commands

A command is one program with its arguments, run as a real process. **Never a shell string**: the runtime starts the program directly, so `;`, `|`, `$(...)` and quotes in an argument reach the program as text.

```yaml
commands:
  nm_respond:
    run: no-mistakes
    args:
      - axi
      - respond
      - --action
      - "{{decision.verdict}}"
      - when: { path: decision.data.findings, exists: true }   # added only when it holds
        args: [--findings, "{{decision.data.findings}}"]
    cwd: "{{worktree.path}}"
    output: toon
    ok_exit: [0, 1]
    timeout: 10m
```

| Key | Meaning |
| --- | --- |
| `run` | REQUIRED. The program, a name looked up on `PATH` or a path. It MUST NOT contain whitespace or shell syntax, and MUST NOT be a shell (`sh`, `bash`, `zsh`, `fish`, `dash`, `ksh`, `csh`, `tcsh`, `cmd`, `powershell`, `pwsh`): a validator reports `shell-command`. |
| `args` | Each entry is one argv entry, a template (§9). An entry `{ when, args }` adds its `args` only when its condition holds. |
| `params` | The values a step's `with:` (or a tool call) passes, each a JSON Schema; the command reads them as `{{args.<name>}}`. When the command is a member's tool, they are the tool's parameters. |
| `cwd` | The working directory, a template. A step's `cwd` overrides it. Default: the runtime's (the reference runtime: the crew file's directory). |
| `env` | Variables added to the runtime's environment, as templates. Secrets appear only as `${secret:NAME}` placeholders, and declared environment values as `${env:NAME}` (§14). |
| `output` | How stdout becomes the step's value: `text` (trimmed; the default), `lines` (non-empty lines), `json`, `toon` ([Token-Oriented Object Notation](https://toonformat.dev), as the `axi` CLIs print) or `exit` (the exit code only). |
| `ok_exit` | Exit codes that count as success. Default `[0]`. Any other code fails the command. Ignored for `output: exit`. |
| `timeout` | The process is killed past it, and the command fails. |
| `retry` | `{ max, every }`: run a failed command again, up to `max` more times. A guard's refusal is never retried. |
| `idempotency` | A template for the command's idempotency key. Within one instance, a command that already succeeded with the same key is not run again: its recorded value is used. Use it for commands that must happen once, such as leasing a worktree, so a resumed instance does not repeat them. |

Before every run, `before_command` guards see `{ command, program, args, cwd, key, gates }` and the command line (program and arguments joined by spaces) as the `command` match subject; a `deny` refuses it and the step fails. After a successful run, `after_command` sees the exit code and value; a guard's `deny` withholds the value and the step fails. A command used as a member's tool passes the same guards, and its `cwd` MUST resolve inside the workspace root of the template instance or member that calls it, when that agent declares a workspace (`agent/v1` §6.6).

A command exposed as a member's or template's tool is checked at every call like any other tool: its path-like and URL-like `params` MUST carry `format: path` (with `x-access: write` when it writes) or `format: uri` for the workspace guard to see them. When the effective workspace (the member's or template's own, or a crew `overrides.workspace`) has `enforce: required`, a command with an unannotated or free-form param (a string without `format: path`/`format: uri`, or an object or array that is not an annotated string) MUST be refused at bind time, naming the command and the param; with `enforce: best_effort`, the runtime binds it and reports the gap as a notice instead.

## 7. Workflows

A workflow is a named stage graph. Its `pattern` is `pipeline@1`, the only workflow pattern of this subset (and the default): the sequential pipeline of the Agent Development Kit's patterns (`crew/v1` §7.8).

| Key | Meaning |
| --- | --- |
| `input` | JSON Schema of the input. An instance whose input does not match is not started. |
| `key` | The instance key, a template over `{{input}}`, `{{params}}` and `{{trigger}}`. Default: a fresh id. Starting a workflow for a key that has an instance, in any state, starts nothing. |
| `stages` | REQUIRED. The stages, in order (§7.1). |
| `gates` | Named gates (§8). |
| `finally` | Steps run when the instance ends, however it ends (§7.3). |
| `timeout` | A duration from the instance's start (across restarts). Past it the instance fails, and its `finally` steps run. Default `limits.timeout`. |
| `output` | The instance's result: a template, or a mapping of templates, rendered when it ends `done`. |

### 7.1 Stages and steps

A **step** is `do:` a target, with what it needs:

| `do` | What it does | Value |
| --- | --- | --- |
| `command:<name>` | Runs the command with `with:` as its `{{args}}`. | The parsed output (§6). |
| `agent:<member>` | Sends `prompt` (REQUIRED) to the member, in its session for this instance. | `{ text, output?, cost_usd }` |
| `template:<name>` | Sends `prompt` (REQUIRED) to the template's instance for `key` (default the workflow instance's key), started in `cwd` when it is new. | `{ text, output?, cost_usd }` |
| `workflow:<name>` | Runs that workflow with `with:` as its input, to its end, as a nested instance keyed `<parent key>/<stage>`. | Its `output`. A nested instance that fails fails the step. A workflow MUST NOT run itself. |
| `gate:<name>` | Decides the gate (§8). | The decision. |

`output` is the answer's validated value when the agent declares an `output` (`agent/v1` §5.2), so a condition or a template reads its fields directly, with no agent or command to parse the text:

```yaml
- id: review
  do: agent:reviewer            # reviewer.yaml declares output: { schema: { ... verdict ... } }
  prompt: "Review {{input.pr}}"
  as: review
  on:
    - when: { path: review.output.verdict, equals: fail }
      goto: implement
      max: 3
```

An answer that does not match the agent's declared output after its retries fails the step, like a refused answer.

A **stage** is a step with an `id` and:

| Key | Meaning |
| --- | --- |
| `as` | Bind the step's value under this name. |
| `when` | A condition (§9.2). When it does not hold, the stage is skipped. |
| `until` | Poll after the step: `{ do, with, as, when, every, timeout }`. While `when` does not hold, wait `every` (default 30s) and run `do` again, binding its value under `as` (default the stage's `as`). Past `timeout` the stage fails. `do` is a `command:`, `agent:` or `template:` step. |
| `retry` | `{ max, every }`: run a failed stage again, up to `max` more times. A guard's refusal is never retried. |
| `timeout` | A duration for one attempt of the stage, polling included. |
| `on` | Routes, checked in order once the stage has its value; the first whose `when` holds (or that has none) is taken (§7.2). With none taken, the next stage runs. |

A stage that fails (its command fails, its agent's answer is refused, a template cannot be filled, its retries run out) fails the instance. An instance that runs past `limits.max_stage_runs` stage runs (default 50, counting every `goto` and retry) fails.

### 7.2 Routes

A route goes somewhere: exactly one of `goto: <stage>`, `gate: <gate>`, `fail: <reason>` (a template) or `end: true`. `max` bounds a `goto` route: taking it more than `max` times in one instance fails the instance, so a fix loop cannot run forever. A validator checks that every `goto` names a stage and every `gate` a gate of the same workflow.

### 7.3 Finally

`finally` steps run when the instance ends, in order, each skipped when its `when` does not hold. While they run, `{{instance.ending}}` is `done` or `failed` and `{{instance.error}}` says why it failed. A failing `finally` step is recorded and the rest still run. Use them to release what the instance holds: a worktree back to the pool, a task put on hold.

## 8. Gates

A gate is a decision with four verdicts: `approve`, `fix`, `deny` and `ask`.

```yaml
gates:
  drive:
    by: [handler:nm-findings, human]          # asked in order
    question: "no-mistakes stopped at {{nm.gate}}"
    with: { findings: "{{nm.findings?}}" }    # what the deciders are shown
    then: { do: command:nm_respond }          # after any verdict but deny
    on: { approve: { goto: validate, max: 12 }, fix: { goto: validate, max: 12 } }
```

| Key | Meaning |
| --- | --- |
| `by` | REQUIRED. Deciders, asked in order: `handler:<name>` (a gate handler the runtime registers), `agent:<member>`, `command:<name>` or `human`. A decider that returns `ask` passes the gate to the next. `human` never asks, so it MUST be last (`gate-order`). When every decider asks, the gate denies. |
| `question` | What the deciders are asked, a template. |
| `with` | What they are shown, templates. |
| `then` | A step run after the decision unless it is `deny`, with the decision bound as `{{decision}}`. |
| `on` | A route per verdict (`approve`, `fix`, `deny`). Default: `approve` and `fix` continue after the stage that raised the gate; `deny` fails the instance. |

A gate is raised by a route (`gate:`) or by a `gate:` stage. Its decision, `{ verdict, by, reason, instructions, data, at }`, is recorded on the instance as `{{gates.<name>}}` (the latest decision of each gate) and is the instance's `{{decision}}` until the next one, and `on_gate` runs with it. A guard that denies `on_gate` fails the instance. The decision is checkpointed before `then` runs: resuming a visit whose decision was already recorded does not decide it again, and a `then` already recorded as done for that decision does not run again. A crash while `then` is still running runs it again on resume, so a `then` with a real side effect should carry an `idempotency` key or be safe to repeat.

- A **handler** decider is code the runtime registers by name with kind `gate` (§12.2). It receives the request (`id`, `workflow`, `key`, `gate`, `stage`, `question`, `context` and the deciders that passed it on) and returns a verdict.
- An **agent** decider is sent the question and the context and answers with a line `VERDICT: approve|fix|deny|ask`, optionally `REASON:` and `INSTRUCTIONS:`. A decider that declares an `output` (`agent/v1` §5.4) with a `verdict` field (`approve`, `fix`, `deny` or `ask`) and optional `reason` and `instructions` strings is read from that value instead. A reply with no readable verdict passes the gate on.
- A **command** decider runs the command with the context as its `{{args}}`; its value is a verdict, or `{ verdict, reason, instructions }`.
- **`human`** asks a person through the host's human channel. The request's `id` is stable for that visit of the gate, across restarts, so a person is never asked the same question twice. While a person decides, the instance is `waiting`.

## 9. Templates and conditions

### 9.1 Templates

A template is a string with `{{path}}` holes. A path is dotted (`input.task.title`, `nm.findings.0.id`) and only reads values: there are no expressions, filters or calls (`interpolation`). A path that holds nothing is an error at run time, unless it ends in `?` (`{{input.task.body?}}`), which reads as empty. A string that is exactly one `{{path}}` keeps the value's own type (an object stays an object); in a longer string, values are text, and objects and lists are JSON.

Templates read: `input`, `params`, `trigger`, `key`, `instance` (`workflow`, `key`, `status`, `started_at`, and in `finally` `ending` and `error`), `decision`, `gates`, `item` (in the supervisor's `dispatch`), `args` (in a command) and the workflow's own bindings. A validator reports a path whose first segment is none of these as `unknown-binding`. A binding MUST NOT shadow one of these names.

### 9.2 Conditions

A condition compares values; it is not a language. Exactly one form:

| Form | Holds when |
| --- | --- |
| `{ path, equals: <value> }` | The value at `path` equals the given value (objects and lists compared as JSON). |
| `{ path, in: [...] }`, `{ path, not_in: [...] }` | It is (not) one of the values. |
| `{ path, exists: true\|false }` | It is (not) set and not null. |
| `{ all: [...] }`, `{ any: [...] }`, `{ not: <condition> }` | As named. |
| `{ every: <path>, where: <condition> }` | The value at `path` is a non-empty list and every element matches `where`, whose paths are relative to the element. |
| `{ some: <path>, where: <condition> }` | Some element matches. |

## 10. Crew patterns

`pattern` names a `pattern/v1` manifest (`crew/v1` §6.2), resolved and locked the same way. For crew/v2 the manifest MAY list `step_fields`: JSON Pointers into its block whose values are step targets the crew must declare. A runtime registers a runner for the pattern's id and major version; loading a crew whose pattern has no runner MUST fail. As for `crew/v1` (`crew/v1` §6.3), each crew pattern is a pattern package of its own, so installing the package adds the pattern; the reference runtime imports `@crewcompose/pattern-<id>` (its `workflowPattern` export) when no runner is registered, and the error names the package when it is not installed.

A trigger without `start` **wakes** the crew: the runtime runs the pattern's runner once. Wakes that arrive while a wake runs fold into one more run.

### 10.1 `supervisor@1`

An always-on supervisor ([`registry/pattern/crewcompose/supervisor/1.0.0`](registry/pattern/crewcompose/supervisor/1.0.0/pattern.yaml)), in the package [`@crewcompose/pattern-supervisor`](packages/ts/pattern-supervisor):

```yaml
supervisor:
  intake: { do: command:backlog_queued, items: tasks }                    # what work there is
  dispatch: { start: workflow:ship, key: "{{item.id}}", input: { task: "{{item}}" } }
```

On every wake (and when an instance ends, which frees a slot) the runner runs `intake.do` (a `command:` or `workflow:` step, with `with:` as templates over `{{params}}` and `{{trigger}}`), reads the list at `intake.items` in its value (anything there that is not a list is no work, as when a CLI prints a sentence for an empty table), and for each item renders `dispatch.key`. An item whose key has an instance of the dispatch workflow, in any state, is skipped: work is dispatched once. Otherwise, while fewer than `limits.max_in_flight` instances run, it starts the workflow with `dispatch.input` (default `{ item }`).

## 11. Durable state

`state.durable: true` requires the runtime to keep instances in a store that survives a restart; a runtime MUST refuse to start such a crew on a store that does not. The runtime:

- checkpoints an instance after every stage, every gate decision and every polling round, and before it waits on a person;
- keeps an append-only event log per instance (stage starts and ends, commands with their argv and exit code, gate decisions, deciders, agent turns with their cost, errors);
- on start, resumes every instance that was `running` or `waiting`, from its last checkpoint.

A stage that was running when the runtime stopped runs again on resume: stages are **at least once**. A command with an `idempotency` key that already succeeded in the instance is not run again, which makes the steps that must happen once (leasing a worktree, opening a pull request) exactly once. A gate waiting on a person is asked again with the same request id (§8); a gate whose decision was already checkpointed is not decided again on resume, and its `then` is not run again once it is recorded done — but, like a stage, a `then` interrupted mid-run is at least once, not exactly once (§8). Harness sessions are not durable: a resumed `template:` or `agent:` step starts a fresh session.

`session` takes the keys of an agent's `session` block (`agent/v1` §6.9): `durable: true` requires the runtime to keep its members' and templates' sessions in a durable session store, or refuse to start the crew. Workflow instance state stays instance state, not memory: a `crew`-scoped memory (`agent/v1` §6.7.1) is bound to one workflow instance (`<crew>/<workflow>/<key>`), so the agents working on one task share it, and the instance's event log records each session's id. An agent session started for a workflow instance records the crew's `session.retention` when the agent file sets none (the agent's own wins). Agent sessions belong to one workflow instance: two instances never share a session or its crew memory identity, even under the same member or template key.

The reference runtime ships a file store (`FileStateStore`: a JSON checkpoint per instance, replaced atomically, and a JSON Lines event log beside it) behind a `StateStore` interface, so a database or a durable-execution engine can take its place.

## 12. Events, hooks and guards

### 12.1 Events

Hooks and guards work as in `crew/v1` §11. crew/v2 keeps the crew/v1 events (`before_message` and `after_message` run around every `agent:` and `template:` step, from `coordinator` to the member) and adds:

| Event | When | Effect of a guard's `deny` |
| --- | --- | --- |
| `on_trigger` | A trigger fired. | That firing is dropped. |
| `on_workflow_start` | An instance is about to start. | It is recorded as failed and does not run. |
| `on_stage_start` | A stage is about to run. | The instance fails. |
| `on_stage_end` | A stage has its value. | Recorded only. |
| `before_command` | A command is about to run. | It does not run; the step fails. |
| `after_command` | A command succeeded. | Its value is withheld; the step fails. |
| `on_gate` | A gate decided. | The instance fails. |
| `on_workflow_end` | An instance ended. | Recorded only. |

`match` narrows an entry by `from`, `to`, `command` (the command line), `workflow`, `stage`, `gate` and `trigger`, each a glob or a list of globs. For example `{ handler: require-gate, match: { command: "gh pr merge *" }, with: { gate: merge } }` lets a merge run only once the instance's `merge` gate has approved.

### 12.2 Gate handlers

A handler catalogue (`handlers/v1`) entry MAY list kind `gate`: it decides gates (§8). A gate decider `handler:<name>` MUST name a handler registered with that kind (`handler-kind`).

## 13. Limits

| Key | Effect |
| --- | --- |
| `max_in_flight` | Instances that may run at once; the supervisor dispatches no more. |
| `max_stage_runs` | Stage runs allowed in one instance (default 50). |
| `timeout` | Default timeout for one instance. |
| `budget_usd` | Model spend allowed per UTC day across the crew. Once agent steps have reported that much, further agent steps fail. A host SHOULD also enforce the cap where the money is spent (the Firstmate example's metering proxy refuses every model call past it). |

A member's or template instance's own limits (`agent/v1` §7.5, tightened by `overrides.limits`) bound each of its sessions; crew limits are unchanged, and every applicable limit is enforced on its own. An agent step whose turn trips a limit fails like any other failed step, so `retry` and routes apply.

## 14. References, lock and secrets

References, versions, integrity pins and `file:` containment are those of `crew/v1` §13, and `templates.<name>.agent` takes the same references as a member's `agent`. The lock file (`crew.lock`, `"spec": "crew/v2"`) records the pattern and every member and template agent reference. Crew files MUST NOT contain secrets: `agent/v1` §10 applies to the whole file and to each command's `env`, whose credentials are `${secret:NAME}` placeholders filled from the runtime's secret store when the command runs. A well-formed `${secret:NAME}` or `${env:NAME}` placeholder is only resolved in a command's `env` and a remote member's `auth`/`headers`; a validator rejects one anywhere else (a command's `args` or `cwd`, a gate's `with` or `question`, a step's `with`), since the runtime would otherwise run or render it as literal, unresolved text (`invalid-secret-placeholder`).

`secrets` and `environment` declare what the crew file itself uses, as in `crew/v1` §13; `used_by` also names `templates.<template>` and `commands.<command>`. The effective set adds every member's and template's agent file. **Pre-flight runs per workflow instance:** before a workflow instance's first stage (and before `on_workflow_start`), the runtime resolves every secret and environment value the commands that workflow's steps can run use, and refuses the instance with every missing name at once (`secret-missing`), so a `ship` workflow that needs `GH_TOKEN` at its last stage fails before its first stage leases a worktree. Members' and templates' own sets are resolved when the crew starts.

## 15. Versioning

`spec: crew/v2` is a new major version because a crew is no longer a single interaction: `workflows` is required, `members` is optional, and `pattern` decides what the crew does when it wakes rather than how one conversation runs. A `crew/v1` file is unchanged and keeps its meaning. Changes within `crew/v2` are additive only. Added since: catalogue `metadata` and `evals` (`agent/v1` §3.1, §3.2). `overrides.workspace` on members and templates, `secrets`, `environment`, `${env:NAME}` in commands' `env` and per-instance pre-flight (§4, §14) were added as minor changes. Planned additive features: webhook, event and status triggers; `pattern:` steps running a `crew/v1` pattern; workflow patterns besides `pipeline@1`; remote members in workflows.

## 16. Validation

A conforming validator MUST check, for one crew/v2 file:

1. YAML well-formedness and duplicate keys.
2. The crew/v2 JSON Schema (`crew-v2.schema.json`).
3. Reference syntax, kind-per-field, and `file:` containment and existence (§14).
4. Members and templates: one of `agent` and `remote` per member, reserved and shared names, no `params`, `prompt_append`, `workspace` or `commands` on a remote member, and each `overrides.workspace` well-formed.
5. The pattern resolves to a valid manifest; its block against its schema; its `member_fields` and `step_fields`; unknown top-level keys.
6. Step targets: every `command:`, `agent:`, `template:`, `workflow:` and `gate:` names something declared, of a kind allowed where it is used.
7. Stage ids and trigger ids unique; routes name stages and gates of their workflow; `max` only on `goto`.
8. Gates: `human` last; `handler:` deciders registered with kind `gate`.
9. Templates and conditions read only known roots (§9.1), with paths, not expressions.
10. Commands are programs, not shells.
11. Event names; handler names, kinds and `with:` schemas when the runtime supplies a catalogue.
12. Secrets, and declared secrets and environment (§14).
13. Catalogue metadata and eval suites, as for agents (`agent/v1` §12.1, checks 11 and 12).

It reports the codes of `agent/v1` §12.1 and `crew/v1` §15, and these:

| Code | Meaning |
| --- | --- |
| `unknown-step` | A step target, a member's or template's `commands` entry, or a trigger's `start` names nothing declared. |
| `unknown-stage` | A `goto` names no stage of its workflow. |
| `unknown-gate` | A route names no gate of its workflow. |
| `unknown-binding` | A template or condition path starts with a name nothing binds. |
| `interpolation` | A `{{ }}` holds something other than a dotted path, or the braces do not balance. |
| `duplicate-name` | Two stages, two triggers, or a member and a template, share a name. |
| `shell-command` | A command's `run` is a shell. |
| `gate-order` | `human` is not a gate's last decider. |

A runtime additionally refuses, when it loads a crew: a pattern with no registered runner, an agent its harness cannot carry, a `handler:` decider that is not registered, a gate with a `human` decider and no human channel, and `state.durable: true` on a store that is not durable.

## 17. Security considerations

- **No shell, anywhere.** A command is a program and an argv; arguments are never interpreted. A validator refuses shells as programs, and templates cannot build code.
- **Every command is guarded.** `before_command` guards see the full command line; an allow-list and a gate requirement on publishing commands (merges) are two handler entries.
- **People decide what is theirs.** A gate whose last decider is `human` cannot be passed by code: when every other decider asks, the person decides, and the question is asked once per visit.
- **Fail closed.** Unknown keys, steps, stages, gates, bindings, events and handlers are errors; a failing guard denies; a gate nobody decides denies.
- **Money is bounded twice.** `limits.budget_usd` stops agent steps; a host enforces the same cap at the model proxy.
- **Supply chain.** Patterns and agents are pinned in the lock file.

## Appendix A. The reference runtime

`createWorkflowCrew(path, options)` in `@crewcompose/adapter` loads, validates and binds a crew/v2 crew. The host supplies:

| Option | What it is |
| --- | --- |
| `adapter` | The harness agents run on: one `HarnessAdapter`, or a function of the agent's context (`kind`, `name`, `key`, `workflow`, `cwd`), so each template instance can run in its own worktree with its own model credentials. |
| `handlers` | A `HandlerRegistry` with the hooks, guards and gate handlers the crew names. |
| `human` | A `HumanChannel`: `ask(request, signal)` resolves with a person's decision. |
| `store` | A `StateStore`; `FileStateStore(dir)` is durable. |
| `params`, `secrets`, `env` | The crew's params, a secret resolver, and the environment commands start from. |
| `onEvent` | Sees every event-log entry as it is written. |
| `patterns` | Crew pattern runners by `<id>@<major>`, over the installed pattern packages. |

`crew.start()` resumes unfinished instances, arms the schedule triggers and fires the immediate ones; `crew.deliver(message)` feeds the message triggers; `crew.run(workflow, input)` runs one instance to its end; `crew.stop()` stops every instance where it is, so the next `start()` resumes it. The Python adapter does not run crew/v2 yet, and the Python validator does not validate it yet.

## Appendix B. Issue #4 coverage

| Building block (issue #4) | This subset |
| --- | --- |
| 1. Triggers | `schedule`, `message`. Webhook, event and status triggers are planned. |
| 2. Templates / dynamic members | `templates` with `max`, `isolation`, a per-key lifecycle, cleanup in `finally`. |
| 3. Workflows | `pipeline@1`: `command:`, `agent:`, `template:`, `workflow:` (nesting), `gate:` steps; `as`, `when`, `until`, `retry`, `timeout`, `on` routes with `max`, `finally`, `output`. `pattern:` steps are planned. |
| 4. Gates | `approve`, `fix`, `deny`, `ask`; handler, agent, command and human deciders; `then`; recorded decisions. |
| 5. Commands | Program, argv, `cwd`, `env`, `output` (with `toon`), `ok_exit`, `timeout`, `retry`, `idempotency`; as steps and as tools. |
| 6. Templating | `{{path}}` and structured conditions. |
| 7. Durable state | Checkpoints, event logs, resume; at-least-once stages, exactly-once idempotent commands. |
| 8. Events | §12.1. |
| 9. Nesting | `workflow:` steps. |
| 10. Extensibility | Crew patterns by reference with registered runners; gate handlers by name. |
