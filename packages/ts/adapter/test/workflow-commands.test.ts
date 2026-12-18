import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HandlerRegistry, type GateDecision } from '../src/handlers.ts';
import { tempDir } from './helpers.ts';
import { crewOf, fakeHarness, humans, ITEMS, SUPERVISOR, TOOL } from './workflow-helpers.ts';

describe('crew/v2 commands', () => {
  it('runs real processes, binds their values and routes on them', async () => {
    const counter = join(tempDir({}), 'n');
    const crew = await crewOf(`${SUPERVISOR}commands:
${ITEMS}  stamp: { run: node, args: ["${TOOL}", json, "task={{args.id}}", "say={{input.say}}"], params: { id: { type: string } }, output: json }
  count: { run: node, args: ["${TOOL}", count, "${counter}"], output: json }
  lines: { run: node, args: ["${TOOL}", echo, "a; rm -rf /", "$(whoami)", "{{stamp.task}}"], output: lines }
workflows:
  work:
    stages:
      - { id: stamp, do: command:stamp, with: { id: t-9 }, as: stamp }
      - { id: poll, do: command:count, as: c, until: { do: command:count, as: c, every: 10ms, when: { path: c.n, in: [3] }, timeout: 20s } }
      - id: loop
        do: command:count
        as: c
        on: [{ when: { path: c.n, not_in: [6] }, goto: loop, max: 5 }]
      - { id: lines, do: command:lines, as: lines }
`);
    const record = await crew.run('work', { say: 'hi there' });
    assert.equal(record.status, 'done', record.error);
    assert.deepEqual(record.bindings.stamp, { task: 't-9', say: 'hi there' });
    assert.deepEqual(record.bindings.c, { n: 6 });
    // Arguments are argv entries: shell syntax arrives as text, never run.
    assert.deepEqual(record.bindings.lines, ['a; rm -rf /', '$(whoami)', 't-9']);
    const events = await crew.store.events('work', record.key);
    assert.equal(events.filter((e) => e.type === 'command').length, 8);
  });

  it('fails a stage on an exit code it does not accept, after its retries, and still runs finally', async () => {
    const crew = await crewOf(`${SUPERVISOR}commands:
${ITEMS}  bad: { run: node, args: ["${TOOL}", fail, "3"], retry: { max: 1, every: 1ms } }
  ok3: { run: node, args: ["${TOOL}", fail, "3"], ok_exit: [0, 3], output: exit }
  cleanup: { run: node, args: ["${TOOL}", echo, cleaned] }
workflows:
  work:
    stages:
      - { id: tolerated, do: command:ok3, as: code }
      - { id: bad, do: command:bad }
      - { id: never, do: command:cleanup }
    finally: [{ do: command:cleanup, as: cleaned }]
`);
    const record = await crew.run('work', {});
    assert.equal(record.status, 'failed');
    assert.match(record.error!, /exited 3: failing with 3/);
    assert.equal(record.bindings.code, 3);
    assert.equal(record.bindings.cleaned, 'cleaned');
    const types = (await crew.store.events('work', record.key)).map((e) => e.type);
    assert.equal(types.filter((t) => t === 'command_failed').length, 1);
    assert.ok(!types.includes('stage_retry'), 'command retries happen inside the step');
  });

  it('counts every stage retry toward limits.max_stage_runs, not just one per stage visit', async () => {
    const crew = await crewOf(`${SUPERVISOR}limits: { max_stage_runs: 3 }
commands:
${ITEMS}  bad: { run: node, args: ["${TOOL}", fail, "1"] }
workflows:
  work:
    stages:
      - { id: bad, do: command:bad, retry: { max: 10, every: 1ms } }
`);
    const record = await crew.run('work', {});
    assert.equal(record.status, 'failed');
    assert.match(record.error!, /ran 3 stages, the limit \(limits\.max_stage_runs\)/);
    const types = (await crew.store.events('work', record.key)).map((e) => e.type);
    assert.equal(types.filter((t) => t === 'command_failed').length, 3, 'the cap stopped it after 3 attempts, far short of the 11 the retry allows');
  });

  it('runs before_command guards on the command line, which can refuse it', async () => {
    const handlers = new HandlerRegistry().guard('deny-on', () => ({ verdict: 'deny', reason: 'not here' }));
    const crew = await crewOf(
      `${SUPERVISOR}commands:
${ITEMS}  merge: { run: node, args: ["${TOOL}", echo, pr, merge] }
workflows:
  work: { stages: [{ id: merge, do: command:merge }] }
guards:
  before_command: [{ handler: deny-on, match: { command: "node * echo pr merge" } }]
`,
      { handlers },
    );
    const record = await crew.run('work', {});
    assert.equal(record.status, 'failed');
    assert.match(record.error!, /refused: not here/);
  });

  it('kills a command past its timeout', async () => {
    const crew = await crewOf(`${SUPERVISOR}commands:
${ITEMS}  slow: { run: node, args: ["${TOOL}", sleep, "5000"], timeout: 100ms }
workflows:
  work: { stages: [{ id: slow, do: command:slow }] }
`);
    const started = Date.now();
    const record = await crew.run('work', {});
    assert.equal(record.status, 'failed');
    assert.match(record.error!, /timed out/);
    assert.ok(Date.now() - started < 4000);
  });

  it('reuses the value of a command that already ran with the same idempotency key', async () => {
    const counter = join(tempDir({}), 'n');
    const crew = await crewOf(`${SUPERVISOR}commands:
${ITEMS}  once: { run: node, args: ["${TOOL}", count, "${counter}"], output: json, idempotency: "once-{{key}}" }
  count: { run: node, args: ["${TOOL}", count, "${counter}.loop"], output: json }
workflows:
  work:
    key: fixed
    stages:
      - { id: once, do: command:once, as: once }
      - { id: loop, do: command:count, as: c, on: [{ when: { path: c.n, not_in: [3] }, goto: once }] }
`);
    const record = await crew.run('work', {});
    assert.equal(record.status, 'done', record.error);
    assert.deepEqual(record.bindings.once, { n: 1 });
    assert.equal(readFileSync(counter, 'utf8'), '1');
  });
});

describe('crew/v2 gates', () => {
  const GATED = `${SUPERVISOR}commands:
${ITEMS}  respond: { run: node, args: ["${TOOL}", json, "verdict={{decision.verdict}}", "by={{decision.by}}"], output: json }
  build: { run: node, args: ["${TOOL}", echo, built], output: text }
workflows:
  work:
    stages:
      - { id: build, do: command:build, as: build, on: [{ gate: review }] }
      - { id: ship, do: command:build }
    gates:
      review:
        by: [handler:triage, human]
        question: "Ship {{build}}?"
        with: { built: "{{build}}" }
        then: { do: command:respond, as: responded }
        on: { fix: { goto: build, max: 1 } }
`;

  it('asks deciders in order: a handler that asks passes it to a person', async () => {
    const handlers = new HandlerRegistry().gate('triage', () => 'ask');
    const people = humans();
    const crew = await crewOf(GATED, { handlers, human: people.channel });
    const run = crew.run('work', {});
    await people.answer('review', { verdict: 'fix', instructions: 'again' });
    await people.answer('review', { verdict: 'approve' });
    const record = await run;
    assert.equal(record.status, 'done', record.error);
    assert.equal(people.asked.length, 2);
    assert.equal(people.asked[0]!.question, 'Ship built?');
    assert.deepEqual(people.asked[0]!.context, { built: 'built' });
    assert.notEqual(people.asked[0]!.id, people.asked[1]!.id);
    assert.deepEqual(record.bindings.responded, { verdict: 'approve', by: 'human' });
    assert.equal(record.gates.review!.by, 'human');
  });

  it('fails the instance on deny, and past a route max', async () => {
    const denying = new HandlerRegistry().gate('triage', () => ({ verdict: 'deny', reason: 'no' }));
    const denied = await (await crewOf(GATED, { handlers: denying, human: humans().channel })).run('work', {});
    assert.equal(denied.status, 'failed');
    assert.match(denied.error!, /gate "review" denied: no/);

    const fixing = new HandlerRegistry().gate('triage', () => 'fix');
    const looped = await (await crewOf(GATED, { handlers: fixing, human: humans().channel })).run('work', {});
    assert.equal(looped.status, 'failed');
    assert.match(looped.error!, /max 1/);
  });

  it('lets an agent member decide, reading its VERDICT line', async () => {
    const crew = await crewOf(
      `${SUPERVISOR}members: { mate: { agent: file:./worker.yaml } }
commands:
${ITEMS}workflows:
  work:
    stages: [{ id: check, do: gate:review, as: verdict }]
    gates: { review: { by: [agent:mate], question: "Is it fine?" } }
`,
      { adapter: fakeHarness((input) => (input.includes('Is it fine?') ? 'VERDICT: approve\nREASON: looks right' : '')) },
    );
    const record = await crew.run('work', {});
    assert.equal(record.status, 'done', record.error);
    assert.equal((record.bindings.verdict as GateDecision).reason, 'looks right');
  });

  it('refuses a crew whose gates need a person when no human channel is given', async () => {
    await assert.rejects(crewOf(GATED, { handlers: new HandlerRegistry().gate('triage', () => 'ask') }), /no human channel/);
  });

  it('keeps a gate `then` value apart from a command idempotency value, even one that would collide on the same key', async () => {
    const handlers = new HandlerRegistry().gate('approve', () => 'approve');
    const crew = await crewOf(
      `${SUPERVISOR}commands:
${ITEMS}  mark: { run: node, args: ["${TOOL}", json, "source=mark"], output: json, idempotency: "gate:ok:1" }
  notify: { run: node, args: ["${TOOL}", json, "source=notify"], output: json }
workflows:
  work:
    stages:
      - { id: before, do: command:mark, as: marked }
      - { id: approve, do: gate:ok }
    gates: { ok: { by: [handler:approve], then: { do: command:notify, as: notified } } }
`,
      { handlers },
    );
    const record = await crew.run('work', {});
    assert.equal(record.status, 'done', record.error);
    assert.deepEqual(record.bindings.marked, { source: 'mark' });
    assert.deepEqual(record.bindings.notified, { source: 'notify' }, "the gate's then ran, not the colliding command's cached value");
  });
});
