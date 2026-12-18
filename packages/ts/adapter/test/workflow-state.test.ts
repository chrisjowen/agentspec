import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createWorkflowCrew } from '../src/workflow/runtime.ts';
import { FileStateStore, MemoryStateStore } from '../src/workflow/state.ts';
import { registry, tempDir } from './helpers.ts';
import { crewFile, fakeHarness, humans, ITEMS, noAskExpected, SUPERVISOR, TOOL } from './workflow-helpers.ts';

describe('crew/v2 durable state', () => {
  it('resumes an instance waiting on a person after the crew restarts', async () => {
    const dir = tempDir({});
    const yaml = `${SUPERVISOR}state: { durable: true }
commands:
${ITEMS}  step: { run: node, args: ["${TOOL}", echo, "{{input.n}}"] }
workflows:
  work:
    key: "job-{{input.n}}"
    stages:
      - { id: before, do: command:step, as: before }
      - { id: approve, do: gate:ok }
      - { id: after, do: command:step, as: after }
    gates: { ok: { by: [human] } }
`;
    const path = crewFile(yaml);
    const first = humans();
    const crew1 = await createWorkflowCrew(path, { adapter: fakeHarness(() => ''), registry, human: first.channel, store: new FileStateStore(dir) });
    await assert.rejects(createWorkflowCrew(path, { adapter: fakeHarness(() => ''), registry, human: first.channel, store: new MemoryStateStore() }), /durable/);
    void crew1.run('work', { n: 7 });
    while (first.asked.length === 0) await new Promise((r) => setTimeout(r, 5));
    await crew1.stop();
    const parked = await crew1.store.load('work', 'job-7');
    assert.equal(parked?.status, 'waiting');
    assert.equal(parked?.bindings.before, '7');

    const second = humans();
    const crew2 = await createWorkflowCrew(path, { adapter: fakeHarness(() => ''), registry, human: second.channel, store: new FileStateStore(dir) });
    await crew2.start();
    await second.answer('ok', { verdict: 'approve' });
    await crew2.idle();
    await crew2.stop();
    const record = await crew2.store.load('work', 'job-7');
    assert.equal(record?.status, 'done', record?.error);
    assert.equal(second.asked[0]!.id, first.asked[0]!.id, 'the same question is asked again after the restart');
    const types = (await crew2.store.events('work', 'job-7')).map((e) => e.type);
    assert.deepEqual(types.filter((t) => t === 'stage_start').length, 2, 'the finished stage did not run again');
  });

  it('resumes a gate whose decision was checkpointed but whose `then` had not run yet, without asking again', async () => {
    const storeDir = tempDir({});
    const counter = join(tempDir({}), 'n');
    const yaml = `${SUPERVISOR}state: { durable: true }
commands:
${ITEMS}  step: { run: node, args: ["${TOOL}", echo, "{{input.n}}"] }
  notify: { run: node, args: ["${TOOL}", count, "${counter}"], output: json }
workflows:
  work:
    key: "job-{{input.n}}"
    stages:
      - { id: before, do: command:step, as: before }
      - { id: approve, do: gate:ok }
      - { id: after, do: command:step, as: after }
    gates: { ok: { by: [human], then: { do: command:notify, as: notified } } }
`;
    const path = crewFile(yaml);
    const first = humans();
    const crew1 = await createWorkflowCrew(path, { adapter: fakeHarness(() => ''), registry, human: first.channel, store: new FileStateStore(storeDir) });
    void crew1.run('work', { n: 1 });
    while (first.asked.length === 0) await new Promise((r) => setTimeout(r, 5));
    await crew1.stop();
    const parked = await crew1.store.load('work', 'job-1');
    assert.equal(parked?.status, 'waiting');
    assert.deepEqual(parked?.cursor, { phase: 'gate', gate: 'ok', stage: 1, visit: 1 });

    // Simulate a crash right after the decision was checkpointed, before `then` ran.
    const crashed = structuredClone(parked)!;
    crashed.status = 'running';
    crashed.gates.ok = { verdict: 'approve', by: 'human', gate: 'ok', at: new Date().toISOString() };
    crashed.cursor = { phase: 'gate', gate: 'ok', stage: 1, visit: 1, decided: true };
    await crew1.store.save(crashed);

    const second = noAskExpected();
    const crew2 = await createWorkflowCrew(path, { adapter: fakeHarness(() => ''), registry, human: second.channel, store: new FileStateStore(storeDir) });
    await crew2.start();
    await crew2.idle();
    await crew2.stop();
    const record = await crew2.store.load('work', 'job-1');
    assert.equal(record?.status, 'done', record?.error);
    assert.equal(second.asked.length, 0, 'a decision already checkpointed is not asked again');
    assert.deepEqual(record?.bindings.notified, { n: 1 });
    assert.equal(record?.bindings.after, '1');
    assert.equal(readFileSync(counter, 'utf8'), '1', '`then` ran exactly once');
  });

  it('resumes a gate whose `then` already ran, without running it again', async () => {
    const storeDir = tempDir({});
    const counter = join(tempDir({}), 'n');
    writeFileSync(counter, '1');
    const yaml = `${SUPERVISOR}state: { durable: true }
commands:
${ITEMS}  step: { run: node, args: ["${TOOL}", echo, "{{input.n}}"] }
  notify: { run: node, args: ["${TOOL}", count, "${counter}"], output: json }
workflows:
  work:
    key: "job-{{input.n}}"
    stages:
      - { id: before, do: command:step, as: before }
      - { id: approve, do: gate:ok }
      - { id: after, do: command:step, as: after }
    gates: { ok: { by: [human], then: { do: command:notify, as: notified } } }
`;
    const path = crewFile(yaml);
    const first = humans();
    const crew1 = await createWorkflowCrew(path, { adapter: fakeHarness(() => ''), registry, human: first.channel, store: new FileStateStore(storeDir) });
    void crew1.run('work', { n: 1 });
    while (first.asked.length === 0) await new Promise((r) => setTimeout(r, 5));
    await crew1.stop();
    const parked = await crew1.store.load('work', 'job-1');

    // Simulate a crash after `then` completed and was checkpointed, before routing's final save.
    const crashed = structuredClone(parked)!;
    crashed.status = 'running';
    crashed.gates.ok = { verdict: 'approve', by: 'human', gate: 'ok', at: new Date().toISOString() };
    crashed.cursor = { phase: 'gate', gate: 'ok', stage: 1, visit: 1, decided: true };
    crashed.thenDone['ok#1'] = { n: 1 };
    await crew1.store.save(crashed);

    const second = noAskExpected();
    const crew2 = await createWorkflowCrew(path, { adapter: fakeHarness(() => ''), registry, human: second.channel, store: new FileStateStore(storeDir) });
    await crew2.start();
    await crew2.idle();
    await crew2.stop();
    const record = await crew2.store.load('work', 'job-1');
    assert.equal(record?.status, 'done', record?.error);
    assert.equal(second.asked.length, 0);
    assert.deepEqual(record?.bindings.notified, { n: 1 });
    assert.equal(readFileSync(counter, 'utf8'), '1', '`then` did not run again');
  });
});
