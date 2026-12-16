import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { HarnessAdapter, SessionPlan } from '../src/adapter.ts';
import { HandlerRegistry, type GateDecision } from '../src/handlers.ts';
import { createWorkflowCrew, parseVerdict, type AgentContext, type HumanChannel, type HumanRequest, type WorkflowCrewOptions } from '../src/workflow/runtime.ts';
import { FileStateStore, MemoryStateStore } from '../src/workflow/state.ts';
import { render, renderString, TemplateError, test as holds } from '../src/workflow/template.ts';
import { referenceCapabilities, referenceCrew } from './reference-adapter.ts';
import { registry, tempDir } from './helpers.ts';

const TOOL = fileURLToPath(new URL('./fixtures/tool.mjs', import.meta.url));
const WORKER = 'spec: agent/v1\nname: worker\nprompt: You do the work.\n';

/** A crew/v2 file with one workflow (`work`) and the given commands, stages and extras, in a fresh directory. */
function crewFile(yaml: string, files: Record<string, string> = {}): string {
  const dir = tempDir({ 'worker.yaml': WORKER, ...files, 'crew.yaml': `spec: crew/v2\nname: test\npattern: supervisor@1\n${yaml}` });
  return join(dir, 'crew.yaml');
}

/** A harness whose model answers each turn with `reply(input, plan)`, recording which agent each session was for. */
function fakeHarness(reply: (input: string, plan: SessionPlan) => string | Promise<string>, seen: AgentContext[] = []) {
  return (context: AgentContext): HarnessAdapter => {
    seen.push(context);
    return {
      id: 'fake',
      capabilities: referenceCapabilities,
      crew: { ...referenceCrew, cost_reporting: true },
      prepare() {},
      async createSession(plan) {
        return { send: async (input) => ({ text: await reply(input, plan), costUsd: 0.01 }), async close() {} };
      },
    };
  };
}

/** A human channel whose answers the test gives later, by gate name. */
function humans() {
  const asked: HumanRequest[] = [];
  const waiting = new Map<string, (decision: GateDecision) => void>();
  const channel: HumanChannel = {
    ask(request, signal) {
      asked.push(request);
      return new Promise((resolve, reject) => {
        waiting.set(request.gate, resolve);
        signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
      });
    },
  };
  const answer = async (gate: string, decision: GateDecision) => {
    while (!waiting.has(gate)) await new Promise((r) => setTimeout(r, 5));
    waiting.get(gate)!(decision);
    waiting.delete(gate);
  };
  return { channel, asked, answer };
}

/** A human channel that fails fast if asked, instead of hanging forever: for asserting a gate is never asked again. */
function noAskExpected() {
  const asked: HumanRequest[] = [];
  const channel: HumanChannel = {
    ask(request) {
      asked.push(request);
      return Promise.reject(new Error(`gate "${request.gate}" was asked again`));
    },
  };
  return { channel, asked };
}

const SUPERVISOR = `supervisor: { intake: { do: command:items, items: tasks }, dispatch: { start: workflow:work, key: "{{item.id}}", input: { task: "{{item}}" } } }\n`;
const ITEMS = `  items: { run: node, args: ["${TOOL}", toon], output: toon }\n`;

async function crewOf(yaml: string, options: Partial<WorkflowCrewOptions> = {}, files: Record<string, string> = {}) {
  return createWorkflowCrew(crewFile(yaml, files), { adapter: fakeHarness(() => 'done'), registry, ...options });
}

describe('crew/v2 templates and conditions', () => {
  it('fills paths, keeping a whole-template value its own type', () => {
    const scope = { task: { id: 't-1', tags: ['a', 'b'], n: 2 } };
    assert.equal(renderString('fix {{task.id}} ({{task.n}})', scope), 'fix t-1 (2)');
    assert.deepEqual(renderString('{{task.tags}}', scope), ['a', 'b']);
    assert.equal(renderString('{{task.tags.1}}', scope), 'b');
    assert.equal(renderString('[{{task.missing?}}]', scope), '[]');
    assert.throws(() => renderString('{{task.missing}}', scope), TemplateError);
    assert.deepEqual(render({ a: ['{{task.id}}'], b: 3 }, scope), { a: ['t-1'], b: 3 });
  });

  it('tests comparisons, lists and combinations', () => {
    const scope = { nm: { outcome: 'checks_passed', findings: [{ severity: 'high' }, { severity: 'low' }] } };
    assert.ok(holds({ path: 'nm.outcome', in: ['checks_passed', 'failed'] }, scope));
    assert.ok(holds({ path: 'nm.outcome', equals: 'checks_passed' }, scope));
    assert.ok(holds({ path: 'nm.pr', exists: false }, scope));
    assert.ok(holds({ some: 'nm.findings', where: { path: 'severity', equals: 'high' } }, scope));
    assert.ok(!holds({ every: 'nm.findings', where: { path: 'severity', equals: 'high' } }, scope));
    assert.ok(!holds({ every: 'nm.none', where: { path: 'x', exists: true } }, scope));
    assert.ok(holds({ all: [{ path: 'nm.outcome', not_in: ['failed'] }, { not: { path: 'nm.outcome', equals: 'x' } }] }, scope));
  });

  it('compares objects and lists structurally, independent of key order', () => {
    const scope = { result: { code: 0, ok: true } };
    assert.ok(holds({ path: 'result', equals: { ok: true, code: 0 } }, scope));
    assert.ok(holds({ path: 'result', in: [{ code: 1, ok: false }, { ok: true, code: 0 }] }, scope));
    assert.ok(!holds({ path: 'result', equals: { ok: true, code: 1 } }, scope));
    assert.ok(!holds({ path: 'result', equals: { ok: true } }, scope));
  });

  it('reads verdicts from an agent decider', () => {
    assert.deepEqual(parseVerdict('VERDICT: fix\nREASON: tests missing\nINSTRUCTIONS: add a test'), { verdict: 'fix', reason: 'tests missing', instructions: 'add a test' });
    assert.equal(parseVerdict('**VERDICT:** Approve').verdict, 'approve');
    assert.equal(parseVerdict('I think it is fine').verdict, 'ask');
  });
});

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

describe('crew/v2 supervisor@1 and triggers', () => {
  it('dispatches each new item once, up to max_in_flight', async () => {
    const people = humans();
    const crew = await crewOf(
      `${SUPERVISOR}limits: { max_in_flight: 1 }
commands:
${ITEMS}workflows:
  work:
    stages: [{ id: approve, do: gate:ok }]
    gates: { ok: { by: [human] } }
`,
      { human: people.channel },
    );
    await crew.wake();
    while (people.asked.length < 1) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual((await crew.store.list()).map((r) => r.key), ['t-1']);
    await crew.wake();
    assert.equal((await crew.store.list()).length, 1, 'max_in_flight held the second item back');
    await crew.start();
    await people.answer('ok', { verdict: 'approve' });
    while (people.asked.length < 2) await new Promise((r) => setTimeout(r, 5));
    assert.equal(people.asked[1]!.key, 't-2');
    await people.answer('ok', { verdict: 'approve' });
    await crew.idle();
    await crew.wake();
    await crew.idle();
    await crew.stop();
    const records = await crew.store.list();
    assert.deepEqual(records.map((r) => [r.key, r.status]), [['t-1', 'done'], ['t-2', 'done']]);
    assert.deepEqual((records[0]!.input as { task: unknown }).task, { id: 't-1', title: 'first task' });
  });

  it('starts a workflow from a message trigger, for matching senders', async () => {
    const crew = await crewOf(`${SUPERVISOR}triggers:
  - { id: inbox, on: message, from: captain, start: workflow:note, input: { text: "{{trigger.text}}" } }
commands:
${ITEMS}  say: { run: node, args: ["${TOOL}", echo, "{{input.text}}"] }
workflows:
  work: { stages: [{ id: noop, do: command:say }] }
  note: { key: "{{input.text}}", stages: [{ id: say, do: command:say, as: said }] }
`);
    await crew.deliver({ from: 'stranger', text: 'ignored' });
    await crew.deliver({ from: 'captain', text: 'hello' });
    await crew.idle();
    const records = await crew.store.list('note');
    assert.deepEqual(records.map((r) => [r.key, r.bindings.said]), [['hello', 'hello']]);
  });
});

describe('crew/v2 templates (dynamic members)', () => {
  it('gives each key its own instance, in its working directory, and lets agents call declared commands', async () => {
    const seen: AgentContext[] = [];
    const reply = async (input: string, plan: SessionPlan) => {
      const tool = plan.tools.find((t) => t.name === 'stamp');
      return `${input} -> ${tool ? await tool.invoke({ id: plan.sessionId.slice(0, 0) + 'x' }) : 'no tool'}`;
    };
    const crew = await crewOf(
      `${SUPERVISOR}templates: { worker: { agent: file:./worker.yaml, max: 1, isolation: worktree, commands: [stamp] } }
commands:
${ITEMS}  stamp: { run: node, args: ["${TOOL}", echo, "stamped {{args.id}}"], params: { id: { type: string } } }
workflows:
  work:
    key: "{{input.id}}"
    stages:
      - { id: one, do: template:worker, prompt: "first {{input.id}}", cwd: "/tmp/{{input.id}}", as: one }
      - { id: two, do: template:worker, prompt: "second", as: two }
`,
      { adapter: fakeHarness(reply, seen) },
    );
    const [a, b] = await Promise.all([crew.run('work', { id: 'a' }), crew.run('work', { id: 'b' })]);
    assert.equal(a.status, 'done', a.error);
    assert.equal(b.status, 'done', b.error);
    assert.equal((a.bindings.one as { text: string }).text, 'first a -> stamped x');
    // One session per key: the second stage reused the first's (created once, at the first stage).
    const sessions = seen.filter((c) => c.key !== '');
    assert.deepEqual(sessions.map((c) => [c.key, c.cwd]).sort(), [['a', '/tmp/a'], ['b', '/tmp/b']]);
    assert.ok(a.costUsd > 0);
  });
});
