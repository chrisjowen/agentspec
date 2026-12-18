import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createWorkflowCrew, FileStateStore, type AgentContext, type GateDecision, type HarnessAdapter, type HumanChannel, type HumanRequest } from '@crewcompose/adapter';
import { DirectoryRegistry } from 'crewcompose';
import { firstmateHandlers } from '../src/handlers.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '../../..');
const FAKE_BIN = join(here, 'fake-bin');
const registry = new DirectoryRegistry(join(root, 'registry'), { defaultRegistry: 'crewcompose' });

/** A harness whose worker writes a file in its worktree, and whose mate writes a one-line brief. */
function harness(seen: AgentContext[]) {
  return (context: AgentContext): HarnessAdapter => {
    seen.push(context);
    return {
      id: 'fake',
      capabilities: Object.fromEntries(['prompt', 'model.prefer', 'model.reasoning', 'events.session', 'events.turn', 'events.tool', 'events.response', 'guards.ask'].map((p) => [p, { support: 'native', note: '' }])) as never,
      crew: { native_subagents: false, parallel_sessions: true, structured_output: false, streaming: false, cost_reporting: true },
      prepare() {},
      async createSession() {
        return {
          async send(input) {
            if (context.kind === 'template') {
              writeFileSync(join(context.cwd!, 'title-case.js'), 'export const titleCase = (s) => s;\n');
              return { text: `implemented: ${input.split('\n')[0]}`, costUsd: 0.02 };
            }
            return { text: `"${input.split('"')[1]}"\n\nBrief: do exactly that.`, costUsd: 0.001 };
          },
          async close() {},
        };
      },
    };
  };
}

/** A person who sends a fix to the ask-user finding and approves the merge. */
function captain(asked: HumanRequest[]): HumanChannel {
  return {
    async ask(request): Promise<GateDecision> {
      asked.push(request);
      if (request.gate === 'captain') return { verdict: 'fix', instructions: 'keep the old name as an alias', data: { findings: 'r2' } };
      return { verdict: 'approve' };
    },
  };
}

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'firstmate-test-'));
  const repo = join(dir, 'repo');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git('config', 'user.email', 'crew@example.com');
  git('config', 'user.name', 'Crew');
  writeFileSync(join(repo, 'README.md'), '# textkit\n');
  git('add', '-A');
  git('commit', '-qm', 'seed');
  const state = join(dir, 'fake');
  execFileSync('mkdir', ['-p', state, join(dir, 'home', 'data')]);
  writeFileSync(join(state, 'state.json'), JSON.stringify({ tasks: [{ id: 'task-1', title: 'Add titleCase', body: 'With tests.', state: 'queued' }], nm: 0, merged: [] }));
  return { dir, repo, state, home: join(dir, 'home') };
}

describe('the Firstmate crew (offline, stand-in CLIs)', () => {
  it('ships a backlog task: worktree, worker, no-mistakes gates, PR checks, a merge a person approved, cleanup', async () => {
    const box = sandbox();
    const seen: AgentContext[] = [];
    const asked: HumanRequest[] = [];
    const statusLog = join(box.home, 'logs', 'status.log');
    const crew = await createWorkflowCrew(join(root, 'examples/firstmate/crew.yaml'), {
      adapter: harness(seen),
      registry,
      handlers: firstmateHandlers({ statusLog, worktreeOf: () => undefined }),
      human: captain(asked),
      store: new FileStateStore(join(box.home, 'state', 'workflows')),
      params: { home: box.home, repo: box.repo, repo_name: 'textkit', pool: join(box.dir, 'pool'), backlog: join(box.home, 'data', 'backlog.md') },
      env: { ...process.env, PATH: `${FAKE_BIN}:${process.env.PATH}`, FAKE_STATE: box.state },
    });
    await crew.wake();
    await crew.idle();

    const record = await crew.store.load('ship', 'task-1');
    assert.equal(record?.status, 'done', record?.error);
    assert.deepEqual(record?.output, { pr: 'https://github.com/o/r/pull/7', merged: 'done' });
    const state = JSON.parse(readFileSync(join(box.state, 'state.json'), 'utf8')) as { tasks: { state: string }[]; merged: string[] };
    assert.equal(state.tasks[0]!.state, 'done');
    assert.deepEqual(state.merged, ['https://github.com/o/r/pull/7']);

    const calls = readFileSync(join(box.state, 'calls.log'), 'utf8').trim().split('\n');
    const nm = calls.filter((c) => c.startsWith('no-mistakes'));
    assert.match(nm[0]!, /^no-mistakes axi run --intent Add titleCase\n?/);
    assert.ok(nm.includes('no-mistakes axi respond --action fix --findings r1 --wait 8m'), 'the crew fixed the auto-fix finding itself');
    assert.ok(nm.includes('no-mistakes axi respond --action fix --findings r2 --instructions keep the old name as an alias --wait 8m'), "the captain's answer went to the gate");
    assert.equal(nm.filter((c) => c.includes('--intent')).length, 1, 'later calls reattach to the same run');
    assert.ok(calls.some((c) => c.startsWith('gh pr merge https://github.com/o/r/pull/7 --squash')));
    assert.ok(calls.at(-1)!.startsWith('treehouse return'), 'the worktree went back to the pool last');

    // The commit the worker's change went into, on the task's branch.
    const log = execFileSync('git', ['log', '--format=%s', 'fm/task-1'], { cwd: box.repo, encoding: 'utf8' });
    assert.equal(log.split('\n')[0], 'Add titleCase');
    assert.deepEqual(asked.map((a) => a.gate), ['captain', 'merge']);
    const worker = seen.find((c) => c.kind === 'template' && c.key === 'task-1');
    assert.match(worker!.cwd!, /wt-fm-task-1$/);
    assert.ok(!existsSync(worker!.cwd!), 'the worktree is gone');
    assert.match(readFileSync(statusLog, 'utf8'), /on_workflow_end ship task-1: done/);
    await crew.stop();
  });

  it('turns a message from the captain into a backlog task with a brief from the mate', async () => {
    const box = sandbox();
    const crew = await createWorkflowCrew(join(root, 'examples/firstmate/crew.yaml'), {
      adapter: harness([]),
      registry,
      handlers: firstmateHandlers({ statusLog: join(box.home, 'logs', 'status.log'), worktreeOf: () => undefined }),
      human: captain([]),
      store: new FileStateStore(join(box.home, 'state', 'workflows')),
      params: { home: box.home, repo: box.repo, repo_name: 'textkit', pool: join(box.dir, 'pool'), backlog: join(box.home, 'data', 'backlog.md') },
      env: { ...process.env, PATH: `${FAKE_BIN}:${process.env.PATH}`, FAKE_STATE: box.state },
    });
    await crew.deliver({ from: 'captain', text: 'add a truncate helper', data: { title: 'Add truncate' } });
    await crew.idle();
    const [intake] = await crew.store.list('intake');
    assert.equal(intake?.status, 'done', intake?.error);
    const state = JSON.parse(readFileSync(join(box.state, 'state.json'), 'utf8')) as { tasks: { id: string; title: string; body: string; state: string }[] };
    assert.deepEqual(state.tasks.at(-1), { id: 'task-2', title: 'Add truncate', body: '"add a truncate helper"\n\nBrief: do exactly that.', state: 'queued' });
    assert.deepEqual(intake?.output, { task: 'task-2' });
  });
});
