import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { validateEvalReportSchema } from 'crewcompose';
import { agentCard, localize } from '../src/a2a-card.ts';
import { ScriptedModel } from '../src/conformance/scripted.ts';
import { HumanScript, toolDouble } from '../src/evals/doubles.ts';
import { referenceHost } from '../src/evals/host.ts';
import { junitXml } from '../src/evals/report.ts';
import { runEvals } from '../src/evals/run.ts';
import { HandlerRegistry } from '../src/handlers.ts';
import { loadAgent } from '../src/load.ts';
import { registry, tempDir } from './helpers.ts';
import { referenceAdapter } from './reference-adapter.ts';

const ROOT = join(import.meta.dirname, '../../../..');
const SUPPORT_DESK = join(ROOT, 'examples/support-desk/config.yaml');

function cli(...args: string[]) {
  const result = spawnSync(process.execPath, ['--conditions=crewcompose-source', join(ROOT, 'packages/ts/crewcompose/src/cli.ts'), 'eval', ...args], { cwd: ROOT, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('A2A agent card', () => {
  it('maps catalogue metadata onto the card', async () => {
    const agent = await loadAgent(SUPPORT_DESK, { registry, handlers: referenceHost().handlers!.catalog() });
    const card = agentCard(agent, { url: 'https://agents.example/support-desk', iconUrl: 'https://agents.example/support-desk/icon.svg' });
    assert.equal(card.name, 'Support Desk');
    assert.equal(card.description, agent.description);
    assert.equal(card.version, '1.0.0');
    assert.deepEqual(card.provider, { organization: 'Crew Compose examples', url: 'https://github.com/chrisjowen/crewcompose' });
    assert.equal(card.iconUrl, 'https://agents.example/support-desk/icon.svg');
    assert.deepEqual(card.skills[0]?.tags, ['support', 'e-commerce', 'refunds']);
    assert.deepEqual(card.skills[0]?.examples, ['Where is order 123?', 'My order 123 arrived damaged. What can you do?']);
  });

  it('localises titles and falls back to the name', () => {
    assert.equal(localize({ en: 'Desk', fr: 'Bureau' }, 'fr'), 'Bureau');
    assert.equal(localize({ en: 'Desk', fr: 'Bureau' }, 'de'), 'Desk');
    assert.equal(localize({ fr: 'Bureau' }, undefined, 'fr'), 'Bureau');
    const bare = { name: 'bare', prompt: 'hi', params: {}, tools: [], mcp: [], skills: [], hooks: {}, guards: {}, extensions: [], memory: [], knowledge: [], events: [], io: { input: { text: true }, output: { text: true } }, secretsDeclared: false, secrets: {}, environment: {} };
    const card = agentCard(bare, { url: 'https://x.example' });
    assert.equal(card.name, 'bare');
    assert.equal(card.iconUrl, undefined);
    assert.deepEqual(card.skills[0]?.tags, []);
  });
});

describe('runtimes ignore evals', () => {
  it('loads an agent whose suites name unknown judges or do not exist', async () => {
    const dir = tempDir({
      'config.yaml': 'spec: agent/v1\nname: a\nprompt: hi\nevals: [file:./evals.yaml, file:./missing.yaml]\n',
      'evals.yaml': 'spec: evals/v1\ncases: [{ id: a, input: hi, expect: [{ judge: { handler: llm-judge } }] }]\n',
    });
    const agent = await loadAgent(join(dir, 'config.yaml'), { handlers: new HandlerRegistry().catalog() });
    assert.equal(agent.name, 'a');
  });
});

describe('eval building blocks', () => {
  it('publishes judges in the handler catalogue', () => {
    const handlers = new HandlerRegistry().judge('j', () => ({ pass: true })).guard('g', () => 'allow');
    assert.deepEqual(handlers.catalog().j?.kinds, ['judge']);
    assert.equal(typeof handlers.getJudge('j'), 'function');
    assert.equal(handlers.getJudge('g'), undefined);
  });

  it('answers tool doubles by condition and fails without one', () => {
    const lookup = toolDouble('lookup', [{ when: { path: 'args.id', equals: 1 }, returns: 'one' }, { fails: 'nope' }]);
    const context = { sessionId: 's', agent: 'a', params: {} };
    assert.equal(lookup({ id: 1 }, context), 'one');
    assert.throws(() => lookup({ id: 2 }, context), /nope/);
    assert.throws(() => toolDouble('x', undefined)({}, context), /no double for tool "x"/);
  });

  it('answers people in order, then declines', async () => {
    const human = new HumanScript(['approve', { verdict: 'fix', instructions: 'shorter' }]);
    const event = { name: 'before_tool_call', data: {}, session: { id: 's', agent: 'a', params: {} } };
    assert.equal(await human.approve({ event, handlers: ['ask-on'], reasons: [] }), true);
    const request = { id: 'r', workflow: 'w', key: 'k', gate: 'g', question: 'q?', context: {}, passed: [], verdicts: [] };
    assert.deepEqual(await human.channel.ask(request, new AbortController().signal), { verdict: 'fix', instructions: 'shorter' });
    assert.equal(await human.approve({ event, handlers: ['ask-on'], reasons: [] }), false);
  });
});

describe('crewcompose eval', () => {
  it("runs the support desk's suite on the reference adapter and reports it", async () => {
    const report = await runEvals(SUPPORT_DESK, { host: { ...referenceHost(), registry }, repeat: 2 });
    assert.ok(validateEvalReportSchema(report), JSON.stringify(validateEvalReportSchema.errors));
    assert.deepEqual(report.summary, { cases: 4, passed: 4, failed: 0, attempts: 8, cost_usd: 0, input_tokens: 0, output_tokens: 0 });
    assert.equal(report.adapter, 'reference');
    assert.match(report.subject.integrity, /^sha256-/);
    assert.match(report.subject.lock ?? '', /^sha256-/);
    assert.deepEqual(report.cases[0]?.attempts[0]?.model, { requested: ['claude-haiku', 'claude-sonnet'] });
    const xml = junitXml(report);
    assert.match(xml, /<testsuite name="file:\.\/evals\/refunds\.yaml" tests="4" failures="0"/);
  });

  it('exits 0 when every case passes and writes the reports', () => {
    const dir = tempDir({});
    const { status, stdout } = cli('examples/support-desk/config.yaml', '--registry', 'registry', '--default-registry', 'crewcompose', '--case', 'refund-declined', '--report', join(dir, 'r.json'), '--junit', join(dir, 'r.xml'));
    assert.equal(status, 0, stdout);
    assert.match(stdout, /^ok refund-declined \(1\/1 attempts passed\)$/m);
    assert.equal((JSON.parse(readFileSync(join(dir, 'r.json'), 'utf8')) as { summary: { cases: number } }).summary.cases, 1);
    assert.match(readFileSync(join(dir, 'r.xml'), 'utf8'), /<testcase classname="support-desk" name="refund-declined"/);
  });

  it('exits 1 when a case fails, naming the failing expectation', () => {
    const dir = tempDir({
      'config.yaml': 'spec: agent/v1\nname: a\nprompt: hi\nevals: [file:./evals.yaml]\n',
      'evals.yaml': 'spec: evals/v1\ncases: [{ id: wrong, input: hi, script: [{ text: hello }], expect: [{ text: { contains: goodbye } }] }]\n',
    });
    const { status, stdout } = cli(join(dir, 'config.yaml'));
    assert.equal(status, 1);
    assert.match(stdout, /^FAIL wrong \(0\/1 attempts passed\)$/m);
    assert.match(stdout, /expect\[0\] text: text "hello" does not contain "goodbye"/);
  });

  it('fails a judge expectation that runs past its timeout, rather than hanging or silently passing', async () => {
    const dir = tempDir({
      'config.yaml': 'spec: agent/v1\nname: a\nprompt: hi\nevals: [file:./evals.yaml]\n',
      'evals.yaml': 'spec: evals/v1\ncases: [{ id: a, input: hi, script: [{ text: hi }], expect: [{ judge: { handler: slow-judge } }] }]\n',
    });
    const handlers = new HandlerRegistry().judge('slow-judge', () => new Promise<never>(() => {}));
    const report = await runEvals(join(dir, 'config.yaml'), { host: { adapter: (model) => referenceAdapter(model), handlers }, judgeTimeoutMs: 20 });
    const expectation = report.cases[0]?.attempts[0]?.expectations[0]!;
    assert.equal(expectation.passed, false);
    assert.match(expectation.message ?? '', /judge "slow-judge" timed out after 20ms/);
  });

  it('fails an attempt a limit stopped, even when its expectations and caps otherwise hold', async () => {
    const slow = referenceAdapter(new ScriptedModel());
    const stuck = {
      ...slow,
      async createSession(plan: Parameters<typeof slow.createSession>[0]) {
        const session = await slow.createSession(plan);
        return { ...session, send: () => new Promise<never>(() => {}) };
      },
    };
    const dir = tempDir({
      'crew.yaml': [
        'spec: crew/v1',
        'name: stuck-crew',
        'pattern: orchestrator@1',
        'members: { lead: { agent: file:./lead.yaml }, helper: { agent: file:./helper.yaml } }',
        'orchestrator: { lead: lead }',
        'limits: { timeout: 50ms }',
        'evals: [file:./evals.yaml]',
        '',
      ].join('\n'),
      'lead.yaml': 'spec: agent/v1\nname: lead\nprompt: You are lead.\n',
      'helper.yaml': 'spec: agent/v1\nname: helper\nprompt: You are helper.\n',
      'evals.yaml': ['spec: evals/v1', 'cases:', '  - id: stuck', '    input: Go', '    limits: { max_turns: 100 }', '    expect: [{ outcome: { status: error } }]', ''].join('\n'),
    });
    const report = await runEvals(join(dir, 'crew.yaml'), { host: { adapter: stuck, registry } });
    const attempt = report.cases[0]?.attempts[0]!;
    assert.equal(attempt.expectations[0]?.passed, true);
    assert.equal(attempt.limits?.within, false);
    assert.equal(attempt.passed, false);
  });

  it("closes the crew's remote member connections even when the attempt errors out", async () => {
    const slow = referenceAdapter(new ScriptedModel());
    const stuck = {
      ...slow,
      async createSession(plan: Parameters<typeof slow.createSession>[0]) {
        const session = await slow.createSession(plan);
        return { ...session, send: () => new Promise<never>(() => {}) };
      },
    };
    let closed = 0;
    const dir = tempDir({
      'crew.yaml': [
        'spec: crew/v1',
        'name: stuck-crew',
        'pattern: orchestrator@1',
        'members: { lead: { agent: file:./lead.yaml }, watcher: { remote: { protocol: mcp, url: http://fake.example/mcp, tool: answer } } }',
        'orchestrator: { lead: lead }',
        'limits: { timeout: 50ms }',
        'evals: [file:./evals.yaml]',
        '',
      ].join('\n'),
      'lead.yaml': 'spec: agent/v1\nname: lead\nprompt: You are lead.\n',
      'evals.yaml': ['spec: evals/v1', 'cases:', '  - id: stuck', '    input: Go', '    limits: { max_turns: 100 }', '    expect: [{ outcome: { status: error } }]', ''].join('\n'),
    });
    await runEvals(join(dir, 'crew.yaml'), {
      host: {
        adapter: stuck,
        registry,
        remote: {
          mcp: async () => ({
            listTools: async () => [{ name: 'answer', inputSchema: { type: 'object', properties: { task: { type: 'string' } }, required: ['task'] } }],
            callTool: async () => ({ text: 'ok', isError: false }),
            close: async () => {
              closed++;
            },
          }),
        },
      },
    });
    assert.equal(closed, 1);
  });

  it('exits 2 for usage errors, an invalid subject and an unknown case', () => {
    assert.equal(cli().status, 2);
    assert.equal(cli('examples/support-desk/config.yaml', '--repeat', '0').status, 2);
    const noEvals = cli('examples/minimal/config.yaml');
    assert.equal(noEvals.status, 2);
    assert.match(noEvals.stderr, /names no eval suites/);
    const unknown = cli('examples/support-desk/config.yaml', '--registry', 'registry', '--default-registry', 'crewcompose', '--case', 'nope');
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /no case "nope"/);
  });
});
