import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parse } from 'yaml';
import { validateCrewV2 } from '../src/crew-v2.ts';
import { parseHandlerCatalog } from '../src/handlers.ts';
import { createLock, parseLock, serializeLock } from '../src/lock.ts';
import { DirectoryRegistry } from '../src/resolver.ts';
import { validateDocument } from '../src/validate.ts';
import { at, codes, ROOT, tempDir } from './helpers.ts';

const registry = new DirectoryRegistry(join(ROOT, 'registry'), { defaultRegistry: 'crewcompose' });
const handlers = {
  ...parseHandlerCatalog(parse(readFileSync(join(ROOT, 'examples/handlers.yaml'), 'utf8'))).catalog!,
  'judge-findings': { kinds: ['gate' as const] },
};

/** The smallest useful crew/v2: a supervisor dispatching a one-stage workflow per backlog item. */
function crew(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    spec: 'crew/v2',
    name: 'test-crew',
    pattern: 'supervisor@1',
    templates: { worker: { agent: 'file:./worker.yaml', max: 2 } },
    triggers: [{ id: 'tick', on: 'schedule', every: '1m' }],
    commands: {
      backlog: { run: 'tasks-axi', args: ['list', '--state', 'queued'], output: 'toon' },
      open_pr: { run: 'gh', args: ['pr', 'create', '--title', '{{input.task.title}}'], cwd: '{{worktree.path}}' },
      worktree: { run: 'treehouse', args: ['get', '--lease', '--json'], output: 'json' },
    },
    workflows: {
      ship: {
        input: { type: 'object', required: ['task'] },
        key: '{{input.task.id}}',
        stages: [
          { id: 'isolate', do: 'command:worktree', as: 'worktree' },
          { id: 'implement', do: 'template:worker', prompt: 'Do {{input.task.title}}', cwd: '{{worktree.path}}', as: 'work' },
          { id: 'review', do: 'gate:merge' },
          { id: 'pr', do: 'command:open_pr', as: 'pr', on: [{ when: { path: 'pr', equals: '' }, goto: 'implement', max: 2 }] },
        ],
        gates: { merge: { by: ['handler:judge-findings', 'human'], on: { fix: { goto: 'implement', max: 3 } } } },
        finally: [{ do: 'command:backlog' }],
      },
    },
    supervisor: { intake: { do: 'command:backlog', items: 'tasks' }, dispatch: { start: 'workflow:ship', key: '{{item.id}}', input: { task: '{{item}}' } } },
    ...extra,
  };
  return Object.fromEntries(Object.entries(doc).filter(([, value]) => value !== undefined));
}

const dir = tempDir({ 'worker.yaml': 'spec: agent/v1\nname: worker\nprompt: Work.\n' });
const check = (doc: unknown) => validateCrewV2(doc, { baseDir: dir, registry, handlers });
type Doc = Record<string, any>;
const edit = (change: (doc: Doc) => void): Doc => {
  const doc = structuredClone(crew()) as Doc;
  change(doc);
  return doc;
};

describe('crew/v2', () => {
  it('accepts a supervisor crew with a gated pipeline', async () => {
    const result = await check(crew());
    assert.deepEqual(result.diagnostics, []);
    assert.equal(result.pattern?.id, 'supervisor');
    assert.deepEqual(result.pattern?.stepFields, ['/intake/do', '/dispatch/start']);
  });

  it('is chosen by validateDocument from its spec', async () => {
    const result = await validateDocument(crew(), { baseDir: dir, registry, handlers });
    assert.deepEqual(result.diagnostics, []);
  });

  it('refuses a shell as a command', async () => {
    const result = await check(edit((d) => (d.commands.backlog = { run: 'bash', args: ['-c', 'tasks-axi list'] })));
    assert.deepEqual(at(result, 'shell-command'), ['/commands/backlog/run']);
    const path = await check(edit((d) => (d.commands.backlog = { run: '/bin/sh', args: ['-c', 'x'] })));
    assert.deepEqual(at(path, 'shell-command'), ['/commands/backlog/run']);
  });

  it('refuses a command line with shell syntax in run', async () => {
    const result = await check(edit((d) => (d.commands.backlog.run = 'tasks-axi list | head')));
    assert.ok(codes(result).includes('schema'));
  });

  it('names step targets that are not declared', async () => {
    const result = await check(
      edit((d) => {
        d.workflows.ship.stages[0].do = 'command:worktre';
        d.workflows.ship.stages[1].do = 'template:wroker';
        d.workflows.ship.finally[0].do = 'workflow:missing';
      }),
    );
    assert.deepEqual(at(result, 'unknown-step'), ['/workflows/ship/finally/0/do', '/workflows/ship/stages/0/do', '/workflows/ship/stages/1/do']);
    assert.match(result.diagnostics.find((d) => d.pointer === '/workflows/ship/stages/0/do')!.message, /did you mean "worktree"/);
  });

  it('checks goto stages and gate names', async () => {
    const result = await check(
      edit((d) => {
        d.workflows.ship.stages[3].on[0].goto = 'implemnt';
        d.workflows.ship.stages[2].do = 'gate:merj';
        d.workflows.ship.stages[0].on = [{ gate: 'nope' }];
      }),
    );
    assert.deepEqual(at(result, 'unknown-stage'), ['/workflows/ship/stages/3/on/0/goto']);
    assert.deepEqual(at(result, 'unknown-gate'), ['/workflows/ship/stages/0/on/0/gate']);
    assert.deepEqual(at(result, 'unknown-step'), ['/workflows/ship/stages/2/do']);
  });

  it('rejects duplicate stage ids and trigger ids', async () => {
    const result = await check(
      edit((d) => {
        d.workflows.ship.stages[1].id = 'isolate';
        d.triggers.push({ id: 'tick', on: 'message', from: 'captain' });
      }),
    );
    assert.deepEqual(at(result, 'duplicate-name').sort(), ['/triggers/1/id', '/workflows/ship/stages/1/id']);
  });

  it('checks that templates read something that is bound', async () => {
    const result = await check(edit((d) => (d.workflows.ship.stages[1].prompt = 'Do {{tsk.title}} in {{worktree.path}}')));
    assert.deepEqual(at(result, 'unknown-binding'), ['/workflows/ship/stages/1/prompt']);
    const condition = await check(edit((d) => (d.workflows.ship.stages[3].on[0].when = { path: 'pull.url', exists: true })));
    assert.deepEqual(at(condition, 'unknown-binding'), ['/workflows/ship/stages/3/on/0/when/path']);
    const expression = await check(edit((d) => (d.workflows.ship.stages[1].prompt = 'Do {{ input.task.title | upper }}')));
    assert.deepEqual(at(expression, 'interpolation'), ['/workflows/ship/stages/1/prompt']);
  });

  it('refuses a binding that would hide a template root', async () => {
    const result = await check(edit((d) => (d.workflows.ship.stages[0].as = 'input')));
    assert.deepEqual(at(result, 'duplicate-name'), ['/workflows/ship']);
  });

  it('needs human to decide last, and gate handlers registered as gates', async () => {
    const order = await check(edit((d) => (d.workflows.ship.gates.merge.by = ['human', 'handler:judge-findings'])));
    assert.deepEqual(at(order, 'gate-order'), ['/workflows/ship/gates/merge/by/0']);
    const kind = await check(edit((d) => (d.workflows.ship.gates.merge.by = ['handler:audit-log', 'human'])));
    assert.deepEqual(at(kind, 'handler-kind'), ['/workflows/ship/gates/merge/by/0']);
    const unknown = await check(edit((d) => (d.workflows.ship.gates.merge.by = ['handler:judge', 'human'])));
    assert.deepEqual(at(unknown, 'unknown-handler'), ['/workflows/ship/gates/merge/by/0']);
  });

  it('checks the supervisor block against the pattern, and its step targets', async () => {
    const result = await check(edit((d) => (d.supervisor.dispatch.start = 'workflow:shp')));
    assert.deepEqual(at(result, 'unknown-step'), ['/supervisor/dispatch/start']);
    const missing = await check(edit((d) => delete d.supervisor));
    assert.ok(codes(missing).includes('pattern-block'));
  });

  it('checks trigger shapes and the workflows they start', async () => {
    const result = await check(
      edit((d) => {
        d.triggers.push({ id: 'inbox', on: 'message', from: 'captain', start: 'workflow:triage' });
        d.triggers.push({ id: 'bad', on: 'schedule' });
      }),
    );
    assert.deepEqual(at(result, 'unknown-step'), ['/triggers/1/start']);
    assert.ok(at(result, 'schema').includes('/triggers/2'));
  });

  it('keeps credentials in command env as secret placeholders', async () => {
    const result = await check(edit((d) => (d.commands.open_pr.env = { GH_TOKEN: 'abc123' })));
    assert.deepEqual(at(result, 'literal-secret'), ['/commands/open_pr/env/GH_TOKEN']);
    const ok = await check(edit((d) => (d.commands.open_pr.env = { GH_TOKEN: '${secret:GITHUB_TOKEN}' })));
    assert.deepEqual(ok.diagnostics, []);
  });

  it('rejects a secret placeholder outside a command env or a remote member auth/headers', async () => {
    const inArgs = await check(edit((d) => (d.commands.open_pr.args = ['pr', 'create', '--token', '${secret:API_KEY}'])));
    assert.deepEqual(at(inArgs, 'invalid-secret-placeholder'), ['/commands/open_pr/args/3']);
    const inCwd = await check(edit((d) => (d.commands.open_pr.cwd = '${secret:API_KEY}')));
    assert.deepEqual(at(inCwd, 'invalid-secret-placeholder'), ['/commands/open_pr/cwd']);
  });

  it('rejects unknown top-level keys and unknown events', async () => {
    const result = await check(crew({ workflow: {}, hooks: { on_stage_ended: [{ handler: 'audit-log' }] } }));
    assert.deepEqual(at(result, 'unknown-key'), ['/workflow']);
    assert.deepEqual(at(result, 'unknown-event'), ['/hooks/on_stage_ended']);
  });

  it('lets hooks and guards match commands, stages and gates', async () => {
    const result = await check(
      crew({
        hooks: { on_stage_end: [{ handler: 'audit-log', match: { workflow: 'ship', stage: 'pr' } }] },
        guards: { before_command: [{ handler: 'ask-on', match: { command: 'gh pr merge*' } }] },
      }),
    );
    assert.deepEqual(result.diagnostics, []);
  });

  it('locks its pattern and its template agents', async () => {
    const doc = crew();
    const { lock, diagnostics } = await createLock(doc, { baseDir: dir, registry });
    assert.deepEqual(diagnostics, []);
    assert.equal(lock.spec, 'crew/v2');
    assert.deepEqual(Object.keys(lock.references).sort(), ['file:./worker.yaml', 'supervisor@1']);
    assert.deepEqual(parseLock(serializeLock(lock)), lock);
  });
});
