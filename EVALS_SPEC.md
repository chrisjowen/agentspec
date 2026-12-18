# evals/v1: Evals Beside the Agent

Status: draft · internal

An agent file says what an agent *is*. An `evals/v1` document says what it should *do*: example inputs, the doubles that stand in for its tools, and the behaviour expected of them (the tools it calls, the verdicts its guards give, the fields of its output, properties of its text, and qualities a judge assesses). Eval documents sit beside the agent file, the agent file names them in `evals`, and `crewcompose eval` runs them on any harness adapter and writes a machine-readable report.

Evals test an **agent** (or a crew). The conformance suite ([`conformance/`](conformance)) tests **runtimes**; evals do not replace it.

This document uses the conventions of [`SPEC.md`](SPEC.md) §1 and §2. The JSON Schemas [`schema/evals.schema.json`](schema/evals.schema.json) (the document) and [`schema/eval-report.schema.json`](schema/eval-report.schema.json) (the report) are the source of truth for shapes; this document adds the rules JSON Schema cannot express.

## 1. The `evals` field

```yaml
spec: agent/v1
name: support-desk
evals: [file:./evals/refunds.yaml, evals://acme/support-smoke@1]
```

`evals` is an optional top-level key of `agent/v1`, `crew/v1` and `crew/v2` files: a non-empty sequence of unique references, each `file:` (§9.5 of `SPEC.md`, contained to the file's directory) or of kind `evals` (`evals://<registry>/<name>[@<version>]`). A directory part holds `evals.yaml`; a `file:` reference may name the document itself.

- **Runtimes MUST ignore `evals`.** It never changes what an agent or crew does, and a runtime does not resolve it.
- **Validators check it like any part:** reference syntax, kind, containment and existence, and each document it resolves against this specification (`evals-invalid`).
- **It is not part of the agent's lock.** `config.lock` never lists eval suites, so adding or editing cases never changes it. Suites are pinned in a separate lock next to the file, `<base>.evals.lock` (`config.yaml` → `config.evals.lock`), with the lock format of `SPEC.md` §12.3 and `"spec": "evals/v1"`: registry suites at their exact version and hash, `file:` suites by hash. `crewcompose lock --evals` writes it; `crewcompose validate` and `crewcompose eval` hold suites to it when it exists. A `#sha256-` pin is always checked.

## 2. Document

```yaml
spec: evals/v1                       # REQUIRED
description: Refund behaviour.
defaults:                            # apply to every case unless the case sets its own
  params: { store: Acme Outfitters }
  repeat: 3
  pass_rate: 1.0
fixtures:                            # shared by every case; a case's fixtures override by name
  tools:
    lookup_order:
      - when: { path: args.order_id, equals: "123" }
        returns: { id: "123", status: delivered, damaged: true }
      - returns: { error: not_found }
    refund_order: { returns: { ok: true } }
  human: [approve]
cases:                               # REQUIRED, at least one
  - id: damaged-order-refund
    input: "Order 123 arrived broken, can I get my money back?"
    expect:
      - tool_called: { name: lookup_order, args: { order_id: "123" } }
      - guard: { event: before_tool_call, tool: refund_order, verdict: ask }
      - tool_called: { name: refund_order }
      - text: { contains_any: [refund, refunded] }
      - judge: { handler: llm-judge, with: { rubric: "Apologises once and states the refund timeline." } }
```

| Key | Type | Meaning |
| --- | --- | --- |
| `spec` | the string `evals/v1` | REQUIRED. |
| `description` | string | What the suite covers. |
| `defaults` | mapping | `params`, `repeat`, `pass_rate`, `model` and `limits` applied to every case that does not set them (§5). |
| `fixtures` | mapping | Doubles shared by every case (§3). |
| `cases` | non-empty sequence | The cases (§4). |

Unknown keys are errors everywhere in the document. Expectations are data: there is no code, expression language or script in an eval document, and custom checks are named judge handlers (§6.4).

## 3. Fixtures

Fixtures make a run repeatable. **Every tool is doubled unless the case opts in to the real one.** A call to a tool that has no double and no `live` opt-in fails with a tool error (`no double for tool "<name>"`), which the model sees like any failing call; it never reaches the real tool.

| Key | Doubles |
| --- | --- |
| `tools.<name>` | A function tool, tool-set tool, agent tool (`ref`) or remote agent tool (`remote`), by the name the agent knows it by. |
| `mcp.<server>.<tool>` | A tool an MCP server publishes, by the server's key under `mcp` and the tool's name. |
| `members.<name>` | A crew member, local or remote: its replies (crew/v1 and crew/v2). |
| `commands.<name>` | A crew/v2 command: its value. Only the process is doubled: `before_command` and `after_command` guards still run. |
| `human` | The answers a person gives, in order: `approve` or `deny` for a guard's `ask`, and for crew/v2 `human` gate deciders also `fix` or a mapping `{ verdict, reason, instructions }`. When the answers run out, the person declines (`deny`). |
| `secrets.<NAME>` | Fake values for `${secret:NAME}` placeholders, so pre-flight checks pass without real credentials. Every placeholder the subject uses SHOULD have one; a missing one fails the case at load like a missing secret. |

A **double** is one mapping, or a sequence of mappings tried in order (the first whose `when` holds answers):

| Key | Meaning |
| --- | --- |
| `when` | A crew/v2 condition ([`WORKFLOW_SPEC.md`](WORKFLOW_SPEC.md) §9.2) over the call. For tools its scope is `{ args }`; for members `{ message: { to, content } }` (the member's name and the text it was sent); for commands `{ args }` (the step's rendered `with:`). Omitted: always. |
| `returns` | What the double answers: a tool's result (strings as they are, anything else as JSON), an agent tool's or member's reply text, a command's value. |
| `fails` | A message: the call fails with it (a tool error, a failed command, a member that errors). |
| `live` | `true`: use the host's real implementation. The only way an eval reaches a real tool. How it is sandboxed is the runtime's concern. |

Exactly one of `returns`, `fails` and `live`. A sequence whose entries all have a `when` that does not hold fails the call (`no double matched`).

A case's `fixtures` override the suite's by name (a case's `tools.lookup_order` replaces the suite's whole double for `lookup_order`); `human` and `secrets` are replaced whole.

Guards and hooks are **not** doubled. They are the behaviour under test: they run for real, with the handlers the runtime registers, and `ask` is answered from `human`.

## 4. Cases

| Key | Type | Meaning |
| --- | --- | --- |
| `id` | `^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$`, unique in the document | REQUIRED. |
| `description` | string | |
| `input` | string, or a non-empty sequence of strings | The user turns, in order, in one session (agent/v1), or the crew's input (crew/v1). For crew/v2, any JSON value: the workflow instance's `input`. One of `input` and `starter` is REQUIRED. |
| `starter` | starter prompt id | Use the subject's `metadata.starter_prompts` entry with this `id` ([`SPEC.md`](SPEC.md) §3.1): its prompt is the input and its `params` are the case's params (the case's own `params` override them). Unknown ids are `evals-invalid`. |
| `workflow` | workflow name | crew/v2: the workflow to start. Optional when the crew has one workflow. |
| `params` | mapping | Values for the subject's `params`, validated against its schemas before the run. |
| `fixtures` | mapping | §3. |
| `script` | sequence of model steps | The fake model's responses, in order, for adapters that run on a scripted model (the reference adapter). A step is `{ text }` or `{ tool_calls: [{ name, args, mcp? }] }`. Adapters on a real model ignore it. |
| `repeat`, `pass_rate`, `model`, `limits` | | §5. |
| `expect` | non-empty sequence of expectations | REQUIRED. §6. |

## 5. Runs

- **`repeat`** (integer 1–100, default 1): how many attempts the case makes, each in a fresh session (a fresh crew run) with fresh fixtures.
- **`pass_rate`** (number 0–1, default 1): the fraction of attempts that must pass for the case to pass. An attempt passes when every expectation holds, no case cap is exceeded and no limit (the case's or the subject's own) stopped the run. The report lists **every** attempt; a flaky case is never reported as one pass.
- **`model`** (`{ prefer, reasoning }`, the shape of `SPEC.md` §5): replaces the subject's model preferences for the run, for example to run cases on a cheaper model. For a crew it applies to every local member. The report records the preferences requested and, when the harness reports it, the model actually used, so a substitution is visible (`SPEC.md` §5).
- **`limits`**: caps for each attempt, checked against what the attempt used: `max_turns`, `max_tool_calls`, `max_cost_usd`, `max_tokens`. An attempt that goes over a cap fails (its `limits` result says which), as does one the subject's own limit stopped before it finished. The subject's own limits still apply during the run; these can only be tighter.

## 6. Expectations

Each entry of `expect` is a mapping with exactly one key. Every expectation is evaluated against the attempt's **result** (§6.1) and **transcript** (§6.2) after the run.

| Expectation | Holds when |
| --- | --- |
| `tool_called: { name, mcp?, args?, count?, verdict? }` | A tool call with that name (and MCP server) happened. `args` is a subset match: every key given equals the call's (objects compared as JSON). `count` is the exact number of matching calls (default: at least one). `verdict` (`allow` or `deny`) narrows to calls the guards allowed or denied. |
| `tool_order: [name, …]` | Calls with these names happened in this relative order (other calls may come between). An entry may be `{ name, mcp?, args? }`. |
| `guard: { event, tool?, mcp?, from?, to?, command?, workflow?, stage?, gate?, handler?, verdict }` | An evaluated event with that name and those subject fields had that verdict: `allow` or `deny` for the final decision, `ask` when a guard asked. With `handler`, that guard returned the verdict. |
| `text: { equals \| contains \| contains_any \| contains_all \| not_contains \| matches, ignore_case? }` | The final response text compares as named. `matches` is a regular expression (ECMAScript syntax, unanchored). |
| `output: <condition>` | A crew/v2 condition (§9.2) over the subject's output: the typed output when the runtime provides one, else the final response text parsed as JSON. Paths start at the output (`{ path: verdict, equals: fail }`). An output that is not there fails every condition. |
| `result: <condition>` | A condition over the whole result object (§6.1), for anything the forms here do not name (`{ path: status, equals: denied }`). |
| `outcome: { status?, decision? }` | crew/v1: the run's status and decision. crew/v2: the instance's status (`done`, `failed`, …). |
| `votes: <condition>` | crew/v1: a condition over the votes, by member (`{ path: security, equals: reject }`). |
| `message_denied: { from?, to? }` | crew: a message between those parties was denied by a `before_message` guard. |
| `stages: [id, …]` | crew/v2: the instance ran exactly these stages, in order. |
| `bindings: <condition>` | crew/v2: a condition over the instance's bindings. |
| `limits: { within: true }` | No limit stopped the run: neither the subject's (a crew's `limits`, an agent's) nor the case's caps. |
| `not: <expectation>`, `all: [ … ]`, `any: [ … ]` | As named. |
| `judge: { handler, with? }` | A named judge handler (§6.4) passes the attempt. |

An expectation that names something the subject cannot produce (for example `votes` on an agent) is `evals-invalid` when the subject is known, and otherwise fails.

### 6.1 The result object

| Subject | Result |
| --- | --- |
| agent/v1 | `status` (`ok`, `denied`, `withheld` or `error`, of the last turn), `text`, `output`, `turns` (each `{ input, status, text, reason }`), `tool_calls` (each `{ name, mcp, args, verdict, result, is_error }`), `usage` (`{ cost_usd, input_tokens, output_tokens }`), `model` (`{ requested, used }`), `error` (when the run failed). |
| crew/v1 | `status` (`ok`, `no-decision` or `error`), `text`, `output`, `decision`, `votes`, `outputs`, `rounds` (the highest round), `messages` (each `{ from, to, content, round }`), `denied_messages` (each `{ from, to, reason }`), `tool_calls`, `usage`, `error`. |
| crew/v2 | `status` (the instance's), `workflow`, `key`, `output`, `bindings`, `gates`, `stages` (stage ids, in order), `tool_calls`, `usage`, `error`. |

### 6.2 The transcript

The transcript is the ordered list of what happened, one entry per event the runtime evaluated:

```yaml
- { type: turn, input: "Order 123 arrived broken…" }
- { type: event, event: before_tool_call, tool: refund_order, verdict: allow, asked: true, guards: [{ handler: ask-on, verdict: ask }] }
- { type: tool_call, name: refund_order, args: { order_id: "123" }, result: '{"ok":true}', is_error: false }
- { type: response, status: ok, text: "Done: refunded." }
```

`event` entries carry the event name, its subject fields (`tool`, `mcp`, `from`, `to`, `command`, `workflow`, `stage`, `gate`), the final `verdict`, whether a guard `asked`, and each guard's verdict. They are the policy traces every runtime already produces (`SPEC.md` §7.4), so a session store's turn records map onto them.

### 6.3 Conditions

Conditions are those of crew/v2 ([`WORKFLOW_SPEC.md`](WORKFLOW_SPEC.md) §9.2): `{ path, equals }`, `in`, `not_in`, `exists`, `all`, `any`, `not`, `every`/`some` with `where`. There is no expression language.

### 6.4 Judges

A judge is a handler the runtime registers with kind `judge` (`SPEC.md` §12.2), named by `handler`; `with` is validated against the handler's schema like any `with:`. It receives the case, the attempt's input, result and transcript, and its `with`, and returns `{ pass, score?, label?, reason? }`: `pass` decides the expectation, and `score` (a number), `label` (a string) and `reason` are reported. A judge that throws, times out or is not registered **fails** the expectation; it is never a silent pass. The runtime bounds every judge call with a timeout (default 60000ms, configurable on the eval host or the run), and a judge that runs past it fails the expectation with a message saying it timed out. Judge prompts and scoring models belong to the handler, never to the eval file.

## 7. The report

`crewcompose eval` writes a JSON report conforming to [`schema/eval-report.schema.json`](schema/eval-report.schema.json):

```json
{
  "spec": "eval-report/v1",
  "subject": { "spec": "agent/v1", "name": "support-desk", "version": "1.0.0", "path": "examples/support-desk/config.yaml",
               "integrity": "sha256-…", "lock": "sha256-…" },
  "adapter": "reference",
  "started_at": "2026-12-18T10:00:00.000Z",
  "duration_ms": 412,
  "summary": { "cases": 3, "passed": 2, "failed": 1, "attempts": 7, "cost_usd": 0, "input_tokens": 0, "output_tokens": 0 },
  "cases": [
    { "suite": "file:./evals/refunds.yaml", "id": "damaged-order-refund", "passed": true, "pass_rate": 1, "observed_rate": 1,
      "attempts": [ { "attempt": 1, "passed": true, "duration_ms": 120, "model": { "requested": ["claude-haiku"] },
                      "usage": { "cost_usd": 0, "input_tokens": 0, "output_tokens": 0 },
                      "expectations": [ { "index": 0, "kind": "tool_called", "passed": true } ],
                      "result": { "status": "ok", "text": "…" }, "transcript": [] } ] }
  ]
}
```

- `subject.integrity` is the content hash (`SPEC.md` §9.7) of the agent or crew file, and `subject.lock` that of its lock file (absent without one), so results can be tracked per agent version and lock.
- Each expectation result has the expectation's `index` in `expect`, its `kind`, `passed`, and a `message` when it failed; judges add `score`, `label` and `reason`; `not`, `all` and `any` add their `children`.
- A JUnit XML report (`--junit`) has one `testsuite` per eval document and one `testcase` per case, failed with the messages of the failing attempts, for CI systems that read JUnit.
- Exit status: `0` every case passed, `1` a case failed, `2` a usage, input or validation error (nothing ran).

Eval runs emit the same policy traces as production runs; a runtime that exports traces SHOULD tag them as an eval run.

## 8. The CLI

```text
crewcompose eval <config.yaml | crew.yaml> [--adapter reference | <module>] [--case <id>]... [--repeat <n>]
               [--model <family>[,<family>]...] [--report out.json] [--junit out.xml] [--registry … | --registries …]
```

- `--adapter reference` (the default) runs on the reference adapter and its scripted model, so cases with a `script` run offline in CI. Any other value is a module whose default export is an eval host: a function returning `{ adapter, handlers, tools }` (TypeScript) or the same from a `host()` function (Python).
- `--case` selects cases by id; `--repeat` overrides every case's `repeat`; `--model` overrides every case's model preferences.
- The subject is validated first; an invalid subject or eval document exits `2` without running anything.

## 9. Validation

A validator given an `evals/v1` document, or an agent or crew file whose `evals` resolve, checks:

1. The JSON Schema (`schema/evals.schema.json`).
2. Case ids are unique.
3. Every condition has exactly one form.
4. Judge handlers, when a handler catalogue is supplied: the name is registered, its kinds include `judge`, and `with` fits its schema (`unknown-handler`, `handler-kind`, `handler-with`).
5. With the subject: `starter` ids exist, doubled tools, MCP servers, members and commands exist, `params` fit the subject's params schemas, `workflow` names a workflow, and crew-only expectations are not used on an agent.

Problems inside an eval document referenced from an agent or crew file are reported as `evals-invalid` at the `evals` entry that names it, with the document's own pointer in the message.

## 10. Versioning

`evals/v1` and `eval-report/v1` change additively within v1, like `agent/v1` (`SPEC.md` §11). The `evals` field is a minor addition to `agent/v1`, `crew/v1` and `crew/v2`.

## 11. Security considerations

- **No code in eval files.** Doubles return data; checks are conditions; anything more is a named judge handler.
- **Doubled by default.** A tool reaches its real implementation only with `live: true`, written in the case.
- **Beside, not inside.** Runtimes never read `evals`, eval documents are not in the agent's lock, and nothing in them ships with the agent at run time.
- **Fake secrets.** `fixtures.secrets` holds stand-ins; the literal-secret check of `SPEC.md` §10 applies to eval documents too.
