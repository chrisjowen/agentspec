# Firstmate, as a crew/v2 crew

An always-on supervisor in one crew file ([`crew.yaml`](crew.yaml)), run for real by a small host
program ([`src/`](src)). It emulates a Firstmate: it takes tasks from its own `tasks-axi` backlog,
leases a `treehouse` worktree for each, has a worker agent implement it there, commits, validates
the work with `no-mistakes`, routes each `no-mistakes` gate to the crew's own judgment or to a
person, watches the pull request's checks with `gh`, and merges only after a person approves.
Every tool is the real CLI; nothing is imitated.

```
tick (1m) ─▶ supervisor@1: tasks-axi list ─▶ ship, once per new task (max 2 at once)

ship:  claim ─▶ isolate ─▶ implement ─▶ diff ─▶ stage ─▶ commit ─▶ validate ─▶ pr ─▶ checks ─▶ approve ─▶ merge ─▶ close
       tasks-axi  treehouse  worker     git     git      git      no-mistakes  gh     gh        person     gh      tasks-axi
                                                                     │  ▲
                                         gate drive: nm-findings ────┤  │ no-mistakes axi respond
                                         gate captain: a person ─────┘──┘ (ask-user findings)
       finally: no-mistakes axi abort (if it failed mid-gate), tasks-axi hold (if it failed), treehouse return

captain message ─▶ intake: the mate agent writes a brief ─▶ tasks-axi add
```

| Part | Where |
| --- | --- |
| The crew: triggers, commands, workflows, gates, guards | [`crew.yaml`](crew.yaml) |
| The worker (one per task, in its worktree) and the mate | [`agents/`](agents) |
| Gate handler `nm-findings`, guards `allow-commands`, `require-gate`, `stay-in-worktree`, hook `status-log` | [`src/handlers.ts`](src/handlers.ts) |
| The human channel: questions as `needs-decision` lines in a supervisor's status file, answers as files | [`src/human.ts`](src/human.ts) |
| The harness: the Claude Agent SDK through the playground's metering proxy to OpenRouter, with a daily spend cap | [`src/host.ts`](src/host.ts) |
| The dashboard: tasks, their passage, gates with decision buttons, the timeline, worker traces, the specs | [`src/dashboard.ts`](src/dashboard.ts) |

## Running it

Give it a home of its own (backlog, state, logs, questions), a checkout of the repository it works
on (initialised with `no-mistakes init`), and an OpenRouter key through the vault:

```sh
HOME_DIR=/tmp/crew; REPO=/src/textkit
mkdir -p $HOME_DIR/data && printf '# Backlog\n\n## In flight\n## Queued\n## Done\n' > $HOME_DIR/data/backlog.md
tasks-axi add fix-slugify "Fix slugify" --kind ship --body "..." --file $HOME_DIR/data/backlog.md

wh-vault run --only OPENROUTER_API_KEY -- \
  node --conditions=crewcompose-source examples/firstmate/src/main.ts run --home $HOME_DIR --repo $REPO --cap 15
# dashboard: http://127.0.0.1:4791/

node --conditions=crewcompose-source examples/firstmate/src/main.ts send --home $HOME_DIR --title "Add truncate" --text "add a truncate helper"
node --conditions=crewcompose-source examples/firstmate/src/main.ts answer --home $HOME_DIR --id ship--fix-slugify--merge--1 --verdict approve
```

- **Money.** Only the metering proxy holds the key. Every model call is priced and added to a
  ledger kept in the home (`state/ledger.json`); once the UTC day's spend reaches `--cap`, the proxy
  refuses every call. The crew also declares `limits.budget_usd`.
- **People.** `by: [human]` gates write the question to `asks/asks/<id>.json` and, with
  `--status-file`, append one `needs-decision` line there; the answer is `asks/answers/<id>.json`,
  written by `answer` or by the dashboard's buttons. A question is asked once per gate visit, also
  across restarts.
- **Restarts.** State is durable (`state/workflows/`). Stop the host and start it again: every
  instance resumes from its last checkpoint, and a gate waiting on a person keeps waiting on the
  same question.

The tests run the whole crew offline, with stand-ins for `tasks-axi`, `treehouse`, `no-mistakes`
and `gh` ([`test/fake-bin`](test/fake-bin)) and a real git repository.
