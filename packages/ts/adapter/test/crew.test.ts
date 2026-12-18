import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { DirectoryRegistry } from 'crewcompose';
import { stringify } from 'yaml';
import type { HarnessAdapter, SessionPlan } from '../src/adapter.ts';
import { CONFORMANCE_DIR, ScriptedModel, startFakeRemote } from '../src/conformance/index.ts';
import { loadCrew } from '../src/crew/load.ts';
import { PatternRegistry, registerPattern, standardPatterns } from '../src/crew/registry.ts';
import { createCrew, type CrewEvent } from '../src/crew/runtime.ts';
import { NativeDelegate } from '../src/crew/sessions.ts';
import { CrewLimitError, UnsupportedFeatureError } from '../src/errors.ts';
import { HandlerRegistry } from '../src/handlers.ts';
import type { Instrumentation, InstrumentedTarget } from '../src/instrumentation.ts';
import { parseLimits, SessionMeter } from '../src/limits.ts';
import { Policy } from '../src/policy.ts';
import type { NativeSession, TurnStore } from '../src/session.ts';
import { MemorySessionStore } from '../src/sessions/memory.ts';
import { referenceAdapter, referenceCapabilities } from './reference-adapter.ts';

const registry = new DirectoryRegistry(join(CONFORMANCE_DIR, '../registry'), { defaultRegistry: 'crewcompose' });

function crewDir(crew: Record<string, unknown>, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'crewcompose-crew-test-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  writeFileSync(join(dir, 'crew.yaml'), stringify(crew));
  return join(dir, 'crew.yaml');
}

const agentFile = (name: string) => `spec: agent/v1\nname: ${name}\nprompt: You are ${name}.\n`;

describe('crews', () => {
  const orchestrator = (extra: Record<string, unknown> = {}) =>
    crewDir(
      {
        spec: 'crew/v1',
        name: 'test-crew',
        pattern: 'orchestrator@1',
        members: { lead: { agent: 'file:./lead.yaml' }, helper: { agent: 'file:./helper.yaml' } },
        orchestrator: { lead: 'lead' },
        ...extra,
      },
      { 'lead.yaml': agentFile('lead'), 'helper.yaml': agentFile('helper') },
    );

  it('loads members from the registry by agent:// reference', async () => {
    const crew = await loadCrew(
      crewDir({ spec: 'crew/v1', name: 'c', pattern: 'committee@1', members: { s: { agent: 'agent://crewcompose/security-reviewer@1' } } }),
      { registry },
    );
    const member = crew.members[0]!;
    assert.equal(member.kind, 'local');
    assert.equal(member.kind === 'local' && member.agent.name, 'security-reviewer');
    assert.equal(member.description, 'Reviews designs for security and privacy risks.');
    assert.equal(crew.outcome.by, 'vote');
  });

  it('refuses a pattern no runner is registered for', async () => {
    const path = crewDir({ spec: 'crew/v1', name: 'c', pattern: 'file:./debate', members: { a: { agent: 'file:./a.yaml' } } }, {
      'a.yaml': agentFile('a'),
      'debate/pattern.yaml': 'spec: pattern/v1\nid: debate\nversion: 1.0.0\nblock: debate\nschema: {}\n',
    });
    await assert.rejects(createCrew(path, { adapter: referenceAdapter(new ScriptedModel()), registry }), /no runner is registered for pattern debate@1 .*install @crewcompose\/pattern-debate/);
  });

  it('refuses a nested pattern no runner is registered for, naming its package', async () => {
    const path = crewDir(
      { spec: 'crew/v1', name: 'c', pattern: 'loop@1', members: { a: { agent: 'file:./a.yaml' } }, loop: { max_iterations: 2, body: { pattern: 'file:./debate', debate: {} } } },
      { 'a.yaml': agentFile('a'), 'debate/pattern.yaml': 'spec: pattern/v1\nid: debate\nversion: 1.0.0\nblock: debate\nschema: {}\n' },
    );
    await assert.rejects(createCrew(path, { adapter: referenceAdapter(new ScriptedModel()), registry }), /no runner is registered for pattern debate@1 \(file:\.\/debate\); install @crewcompose\/pattern-debate/);
  });

  it('finds installed pattern packages and process-wide registrations only when discovering', async () => {
    assert.equal(await new PatternRegistry().resolve('loop', 1), undefined);
    assert.equal((await standardPatterns().resolve('loop', 1))?.id, 'loop');
    assert.equal(await standardPatterns().resolve('no-such-pattern', 1), undefined);
    const echo = { id: 'echo-test', major: 1, run: async () => ({ status: 'ok' as const, answer: 'echo' }) };
    registerPattern(echo);
    assert.equal(standardPatterns().get('echo-test', 1), echo);
    assert.equal(new PatternRegistry().get('echo-test', 1), undefined);
  });

  it('refuses at load time a capability a member lacks, naming it', async () => {
    const path = crewDir(
      { spec: 'crew/v1', name: 'c', pattern: 'committee@1', members: { a: { agent: 'file:./a.yaml' }, b: { agent: 'file:./b.yaml' } }, committee: { parallel: true }, outcome: { by: 'last' } },
      { 'a.yaml': agentFile('a'), 'b.yaml': agentFile('b') },
    );
    const serial = { ...referenceAdapter(new ScriptedModel()), id: 'serial', crew: { native_subagents: false, parallel_sessions: false, structured_output: false, streaming: false, cost_reporting: false } };
    const error = await createCrew(path, { adapter: serial, registry }).catch((e: unknown) => e);
    assert.ok(error instanceof UnsupportedFeatureError, String(error));
    assert.deepEqual(error.issues.map((i) => i.part), ['crew.parallel_sessions', 'crew.parallel_sessions']);
    assert.match(error.message, /member "a" \(serial\) lacks parallel_sessions/);
  });

  it("refuses at load time a crew override's workspace a member's harness cannot enforce, even when the member declares none itself", async () => {
    const path = crewDir(
      { spec: 'crew/v1', name: 'c', pattern: 'committee@1', members: { a: { agent: 'file:./a.yaml', overrides: { workspace: { write: ['out/**'] } } } }, outcome: { by: 'last' } },
      { 'a.yaml': agentFile('a') },
    );
    const noFs = {
      ...referenceAdapter(new ScriptedModel()),
      capabilities: { ...referenceCapabilities, 'workspace.fs': { support: 'unsupported' as const, note: 'This harness has no filesystem sandbox.' } },
    };
    const error = await createCrew(path, { adapter: noFs, registry }).catch((e: unknown) => e);
    assert.ok(error instanceof UnsupportedFeatureError, String(error));
    assert.match(error.message, /workspace\.fs at \/members\/a\/overrides\/workspace: This harness has no filesystem sandbox\./);
  });

  it('refuses mode: native for a delegate with its own limits on a harness that cannot attribute a delegate\'s usage', async () => {
    const path = crewDir(
      {
        spec: 'crew/v1',
        name: 'test-crew',
        pattern: 'orchestrator@1',
        members: { lead: { agent: 'file:./lead.yaml' }, helper: { agent: 'file:./helper.yaml' } },
        orchestrator: { lead: 'lead', mode: 'native' },
      },
      { 'lead.yaml': agentFile('lead'), 'helper.yaml': `${agentFile('helper')}limits: { max_turns: 3 }\n` },
    );
    const model = new ScriptedModel();
    const adapter = { ...referenceAdapter(model), crew: { ...referenceAdapter(model).crew, delegate_usage_reporting: false } };
    const error = await createCrew(path, { adapter, registry }).catch((e: unknown) => e);
    assert.ok(error instanceof UnsupportedFeatureError, String(error));
    assert.match(error.message, /delegate_usage_reporting/);
    assert.match(error.message, /orchestrator\.mode: coordinated|coordinated mode/);
  });

  it('streams remote replies to onEvent and records every message', async () => {
    const remote = await startFakeRemote();
    try {
      const path = crewDir(
        {
          spec: 'crew/v1',
          name: 'test-crew',
          pattern: 'orchestrator@1',
          members: { lead: { agent: 'file:./lead.yaml' }, research: { remote: { protocol: 'a2a', card: `${remote.url}/.well-known/agent-card.json` } } },
          orchestrator: { lead: 'lead' },
        },
        { 'lead.yaml': agentFile('lead') },
      );
      const model = new ScriptedModel();
      model.push([{ tool_calls: [{ name: 'research', args: { prompt: 'Look it up' } }] }, { text: 'Done.' }]);
      const crew = await createCrew(path, { adapter: referenceAdapter(model), registry });
      assert.equal(crew.members.find((m) => m.name === 'research')?.description, 'Deep research on a topic (a conformance fixture).');
      const events: CrewEvent[] = [];
      const result = await crew.run('Go', { onEvent: (e) => events.push(e) });
      await crew.close();
      assert.equal(result.text, 'Done.');
      assert.equal(events.filter((e) => e.type === 'delta').length, 2);
      assert.deepEqual(
        events.filter((e) => e.type === 'message').map((e) => (e.type === 'message' ? `${e.message.from}->${e.message.to}` : '')),
        ['user->lead', 'lead->research', 'research->lead', 'lead->user'],
      );
    } finally {
      remote.stop();
    }
  });

  it("counts a withheld reply's real cost toward the crew's cost total too", async () => {
    const path = crewDir(
      { spec: 'crew/v1', name: 'c', pattern: 'orchestrator@1', members: { lead: { agent: 'file:./lead.yaml' } }, orchestrator: { lead: 'lead' } },
      { 'lead.yaml': `${agentFile('lead')}guards:\n  before_response: [{ handler: deny }]\n` },
    );
    const model = new ScriptedModel();
    model.push([{ text: 'quiet answer', usage: { cost_usd: 0.4 } }]);
    const handlers = new HandlerRegistry().guard('deny', () => 'deny');
    const crew = await createCrew(path, { adapter: referenceAdapter(model), registry, handlers });
    const result = await crew.run('Go');
    assert.match(result.text, /\[lead: denied by guard "deny"\]/);
    assert.equal(result.costUsd, 0.4);
  });

  it('denies messages over the message limit', async () => {
    const model = new ScriptedModel();
    // The user's message to the lead is the one message allowed.
    model.push([{ tool_calls: [{ name: 'helper', args: { prompt: 'one' } }] }, { text: 'Gave up.' }]);
    const crew = await createCrew(orchestrator({ limits: { max_messages: 1 } }), { adapter: referenceAdapter(model), registry });
    const result = await crew.run('Go');
    assert.equal(result.text, 'Gave up.');
    assert.ok(model.seen.some((s) => s.includes("[helper: message denied: the crew's message limit (1) is reached]")), model.seen.join('\n'));
  });

  it("counts a native delegate's own spend against the crew run too", async () => {
    const model = new ScriptedModel();
    model.push([{ tool_calls: [{ name: 'helper', args: { prompt: 'one' } }] }, { text: 'Helped.', usage: { cost_usd: 0.3 } }, { text: 'Done.' }]);
    const crew = await createCrew(orchestrator(), { adapter: referenceAdapter(model), registry });
    const result = await crew.run('Go');
    assert.equal(result.text, 'Done.');
    assert.equal(result.costUsd, 0.3);
    assert.equal(result.transcript.find((m) => m.from === 'helper' && m.to === 'lead')?.reportedCostUsd, 0.3);
  });

  it('always uses the emulated respond tool for a native sub-agent, even when its adapter declares output.json native', async () => {
    const model = new ScriptedModel();
    model.push([
      { tool_calls: [{ name: 'helper', args: { prompt: 'task' } }] },
      { tool_calls: [{ name: 'respond', args: { verdict: 'ok' } }] },
      { text: 'Helper answered.' },
      { text: 'Done.' },
    ]);
    const base = referenceAdapter(model);
    const nativeOutput: HarnessAdapter = { ...base, capabilities: { ...referenceCapabilities, 'output.json': { support: 'native', note: 'native, for this test' } } };
    const path = crewDir(
      {
        spec: 'crew/v1',
        name: 'test-crew',
        pattern: 'orchestrator@1',
        members: { lead: { agent: 'file:./lead.yaml' }, helper: { agent: 'file:./helper.yaml' } },
        orchestrator: { lead: 'lead' },
      },
      {
        'lead.yaml': agentFile('lead'),
        'helper.yaml': `${agentFile('helper')}output:\n  schema: { type: object, required: [verdict], properties: { verdict: { type: string } } }\n`,
      },
    );
    const crew = await createCrew(path, { adapter: nativeOutput, registry });
    const result = await crew.run('Go');
    assert.equal(result.text, 'Done.');
    assert.ok(model.seen.some((s) => s.includes('Helper answered.')), model.seen.join('\n'));
    assert.ok(!model.seen.some((s) => s.includes('withheld')), model.seen.join('\n'));
  });

  it('stops a run at its timeout and still ends every session', async () => {
    const model = new ScriptedModel();
    const records: string[] = [];
    const slow = referenceAdapter(model);
    const adapter = {
      ...slow,
      async createSession(plan: Parameters<typeof slow.createSession>[0]) {
        const session = await slow.createSession(plan);
        return { ...session, send: () => new Promise<never>(() => {}) };
      },
    };
    const path = crewDir(
      {
        spec: 'crew/v1',
        name: 'test-crew',
        pattern: 'orchestrator@1',
        members: { lead: { agent: 'file:./lead.yaml' }, helper: { agent: 'file:./helper.yaml' } },
        orchestrator: { lead: 'lead' },
        limits: { timeout: '50ms' },
        hooks: { on_crew_end: [{ handler: 'record' }] },
      },
      { 'lead.yaml': `${agentFile('lead')}hooks:\n  on_session_end: [{ handler: record }]\n`, 'helper.yaml': agentFile('helper') },
    );
    const handlers = new HandlerRegistry().hook('record', (e) => {
      records.push(`${e.session.agent}:${e.name}`);
    });
    const crew = await createCrew(path, { adapter, registry, handlers });
    await assert.rejects(crew.run('Go'), CrewLimitError);
    assert.deepEqual(records, ['lead:on_session_end', 'test-crew:on_crew_end']);
  });

  it('does not start or deliver a delegate message after the timeout', async () => {
    const model = new ScriptedModel();
    model.push([{ tool_calls: [{ name: 'helper', args: { prompt: 'do it' } }] }]);
    const slow = referenceAdapter(model);
    const adapter = {
      ...slow,
      async createSession(plan: Parameters<typeof slow.createSession>[0]) {
        const session = await slow.createSession(plan);
        if (plan.agent.name !== 'lead') return session;
        return {
          ...session,
          async send(input: string) {
            await new Promise((r) => setTimeout(r, 200));
            return session.send(input);
          },
        };
      },
    };
    const path = crewDir(
      {
        spec: 'crew/v1',
        name: 'test-crew',
        pattern: 'orchestrator@1',
        members: { lead: { agent: 'file:./lead.yaml' }, helper: { agent: 'file:./helper.yaml' } },
        orchestrator: { lead: 'lead', mode: 'coordinated' },
        limits: { timeout: '50ms' },
      },
      { 'lead.yaml': agentFile('lead'), 'helper.yaml': agentFile('helper') },
    );
    const crew = await createCrew(path, { adapter, registry });
    await assert.rejects(crew.run('Go'), CrewLimitError);
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(model.seen.some((s) => s.includes("[helper: message denied: the crew's run has ended]")), model.seen.join('\n'));
    assert.equal(model.systemPrompts.includes('You are helper.'), false);
  });
});

describe('member sessions', () => {
  it("stores a native delegate's session and each delegation as a turn, with the crew's retention unless the member sets its own", async () => {
    const model = new ScriptedModel();
    model.push([
      { tool_calls: [{ name: 'helper', args: { prompt: 'task one' } }] },
      { text: 'answer one' },
      { tool_calls: [{ name: 'helper', args: { prompt: 'task two' } }] },
      { text: 'the secret' },
      { text: 'Done.' },
    ]);
    const path = crewDir(
      {
        spec: 'crew/v1',
        name: 'test-crew',
        pattern: 'orchestrator@1',
        members: { lead: { agent: 'file:./lead.yaml' }, helper: { agent: 'file:./helper.yaml' } },
        orchestrator: { lead: 'lead', mode: 'native' },
        session: { retention: '7d' },
      },
      {
        'lead.yaml': `${agentFile('lead')}session: { retention: 1d }\n`,
        'helper.yaml': `${agentFile('helper')}hooks:\n  on_session_start: [{ handler: record }]\n  on_session_end: [{ handler: record }]\nguards:\n  before_response: [{ handler: no-secret }]\n`,
      },
    );
    const events: string[] = [];
    const handlers = new HandlerRegistry()
      .hook('record', (e) => {
        events.push(`${e.name} resumed=${String(e.data.resumed)}`);
      })
      .guard('no-secret', (e) => (String(e.data.response ?? '').includes('secret') ? { verdict: 'deny', reason: 'no secrets' } : 'allow'));
    const sessions = new MemorySessionStore();
    const adapter = referenceAdapter(model);
    const reported = { ...adapter, async createSession(plan: Parameters<typeof adapter.createSession>[0]) {
      const session = await adapter.createSession(plan);
      return { ...session, send: async (input: string) => ({ ...(await session.send(input)), costUsd: 0.25 }) };
    } };
    const crew = await createCrew(path, { adapter: reported, registry, handlers, sessions });
    const result = await crew.run('Go');
    assert.equal(result.text, 'Done.');
    assert.deepEqual(events, ['on_session_start resumed=false', 'on_session_end resumed=false']);
    const [helper] = await sessions.list({ agent: 'helper' });
    assert.ok(helper, 'the native delegate has a stored session');
    assert.equal(helper.retention, '7d', "the crew's retention, as the helper sets none");
    const { turns } = (await sessions.load(helper.id))!;
    assert.deepEqual(
      turns.map((t) => [t.index, t.input, t.status, t.output ?? t.reason]),
      [
        [0, 'task one', 'ok', 'answer one'],
        [1, 'task two', 'withheld', 'no secrets'],
      ],
    );
    const [lead] = await sessions.list({ agent: 'lead' });
    assert.equal(lead?.retention, '1d', "a member's own retention wins over the crew's");
    assert.ok(helper.identity?.crew && helper.identity.crew === lead?.identity?.crew, 'the delegate shares the run\'s crew identity');
    // The lead's harness reported a cost: it is kept on its stored turn.
    assert.equal((await sessions.load(lead!.id))!.turns[0]?.costUsd, 0.25);
  });
});

describe('crew instrumentation', () => {
  it("binds the crew's own target with the endpoint a member's otel block configures, so crew spans export to the same place", async () => {
    const seen: InstrumentedTarget[] = [];
    const probe: Instrumentation = { name: 'probe', bind: (target) => void seen.push(target) };
    const path = crewDir(
      {
        spec: 'crew/v1',
        name: 'test-crew',
        pattern: 'orchestrator@1',
        members: { lead: { agent: 'file:./lead.yaml' }, helper: { agent: 'file:./helper.yaml' } },
        orchestrator: { lead: 'lead' },
      },
      { 'lead.yaml': `${agentFile('lead')}extensions: [otel@1]\notel:\n  endpoint: "\${secret:OTLP_URL}"\n`, 'helper.yaml': agentFile('helper') },
    );
    await createCrew(path, { adapter: referenceAdapter(new ScriptedModel()), registry, instrumentation: [probe], secrets: () => 'http://localhost:4318' });
    const crewTarget = seen.find((t) => t.kind === 'crew');
    assert.ok(crewTarget, `no crew target in ${seen.map((t) => t.kind).join(', ')}`);
    assert.equal((crewTarget!.blocks.otel as { endpoint?: string }).endpoint, '${secret:OTLP_URL}');
  });
});

describe('NativeDelegate', () => {
  const session = { id: 's', agent: 'helper', params: {} };
  /** A delegate's session over a bare policy and meter, its turns stored nowhere. */
  const native = (policy: Policy, meter: SessionMeter): NativeSession => ({
    plan: { policy, params: {}, limits: meter } as unknown as SessionPlan,
    start: async () => ({ append: async () => {} }) as unknown as TurnStore,
  });

  it("reports a delegate's own cost informationally, never on the field the crew budget counts", async () => {
    const policy = new Policy({ hooks: {}, guards: {} }, session, { handlers: new HandlerRegistry() });
    const meter = new SessionMeter(parseLimits({}), policy);
    const delegate = new NativeDelegate('helper', native(policy, meter), true);
    assert.equal(await delegate.before('task'), undefined);
    meter.usage({ costUsd: 0.3 });
    const reply = await delegate.after('task', 'answer');
    assert.deepEqual(reply, { status: 'ok', text: 'answer', reportedCostUsd: 0.3 });
    assert.equal('costUsd' in reply, false);
  });

  it("reports unknown (never 0) when the harness cannot attribute a delegate's own usage", async () => {
    const policy = new Policy({ hooks: {}, guards: {} }, session, { handlers: new HandlerRegistry() });
    const meter = new SessionMeter(parseLimits({}), policy);
    const delegate = new NativeDelegate('helper', native(policy, meter), false);
    assert.equal(await delegate.before('task'), undefined);
    meter.usage({ costUsd: 0.3 });
    const reply = await delegate.after('task', 'answer');
    assert.deepEqual(reply, { status: 'ok', text: 'answer', reportedCostUsd: null });
    assert.equal('costUsd' in reply, false);
  });
});
