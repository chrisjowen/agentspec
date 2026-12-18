import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ScriptedModel } from '@crewcompose/adapter/conformance';
import { DeepAgentsAdapter } from '@crewcompose/adapter-deepagents';
import { ScriptedChatModel } from '@crewcompose/adapter-deepagents/testing';
import { DirectoryRegistry } from 'crewcompose';
import { liveAdapter, type AdapterFactory } from '../src/harness.ts';
import { Ledger } from '../src/ledger.ts';
import { MeteringProxy } from '../src/proxy.ts';
import { RequestError } from '../src/sandbox.ts';
import { Playground, type RunRequest, type StreamEvent } from '../src/session.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const example = (dir: string, files: string[]) => Object.fromEntries(files.map((f) => [f, readFileSync(join(ROOT, 'examples', dir, f), 'utf8')]));
// The support desk's metadata names its icon and its eval suite, so they are part of its file set.
const SUPPORT = example('support-desk', ['config.yaml', 'skills/refund-policy/SKILL.md', 'icon.svg', 'evals/refunds.yaml']);
const RESEARCH = example('research-crew', ['crew.yaml', 'agents/lead.yaml', 'agents/researcher.yaml', 'agents/writer.yaml']);
/** The pattern presets the playground lists besides the orchestrator and the committee. */
const PATTERN_PRESETS = {
  parallel: example('parallel-review', ['crew.yaml', 'agents/security.yaml', 'agents/performance.yaml', 'agents/docs.yaml', 'agents/lead.yaml']),
  hierarchy: example('hierarchy-launch', ['crew.yaml', 'agents/director.yaml', 'agents/eng-lead.yaml', 'agents/marketing-lead.yaml', 'agents/backend.yaml', 'agents/frontend.yaml']),
  refine: example('refine-crew', ['crew.yaml', 'agents/writer.yaml', 'agents/editor.yaml']),
  approval: example('approval-crew', ['crew.yaml', 'agents/planner.yaml', 'agents/executor.yaml']),
};

let proxy: MeteringProxy;
let script: ScriptedModel;

/** Deep Agents on a scripted model: the runner's whole path, offline. */
const scripted: AdapterFactory = () => new DeepAgentsAdapter({ model: new ScriptedChatModel(script), onNotice: () => {} });

function playground(options: { adapters?: AdapterFactory; ledger?: Ledger; askTimeoutMs?: number; maxActiveTurns?: number } = {}): Playground {
  return new Playground({
    proxy,
    ledger: options.ledger ?? new Ledger({ capUsd: 10 }),
    registry: new DirectoryRegistry(join(ROOT, 'registry'), { defaultRegistry: 'crewcompose' }),
    handlersPath: join(ROOT, 'examples/handlers.yaml'),
    adapters: options.adapters ?? liveAdapter,
    workRoot: mkdtempSync(join(tmpdir(), 'playground-test-')),
    askTimeoutMs: options.askTimeoutMs ?? 5_000,
    ...(options.maxActiveTurns !== undefined ? { maxActiveTurns: options.maxActiveTurns } : {}),
  });
}

const request = (files: Record<string, string>, entry: string, harness: RunRequest['harness'], model?: string): RunRequest => ({ files, entry, harness, ...(model ? { model } : {}) });

before(async () => {
  proxy = new MeteringProxy({ apiKey: 'unused', ledger: new Ledger({ capUsd: 10 }) });
  await proxy.listen();
});
after(() => proxy.close());

describe('check', () => {
  it('accepts the presets on every harness', async () => {
    const pg = playground();
    for (const harness of ['claude-agent-sdk', 'pi', 'deepagents'] as const) {
      const agent = await pg.check(request(SUPPORT, 'config.yaml', harness));
      assert.ok(agent.ok, `${harness}: ${JSON.stringify(agent.problems)}`);
      assert.deepEqual(agent.bindings, [{ agent: 'support-desk', model: 'anthropic/claude-haiku-5.5', family: 'claude-haiku' }]);
      const crew = await pg.check(request(RESEARCH, 'crew.yaml', harness));
      assert.ok(crew.ok, `${harness}: ${JSON.stringify(crew.problems)}`);
      assert.equal(crew.kind, 'crew');
      assert.deepEqual(crew.clamped, ['timeout 600s → 240s']);
      for (const [name, files] of Object.entries(PATTERN_PRESETS)) {
        const checked = await pg.check(request(files, 'crew.yaml', harness));
        // A harness that cannot run sessions at once refuses parallel@1 up front, as it should.
        if (name === 'parallel' && !checked.ok) assert.ok(checked.problems.every((p) => p.message.includes('parallel_sessions')), `${harness} ${name}: ${JSON.stringify(checked.problems)}`);
        else assert.ok(checked.ok, `${harness} ${name}: ${JSON.stringify(checked.problems)}`);
      }
    }
  });

  it("reports the reference validator's diagnostics with their file and line", async () => {
    const files = { ...RESEARCH, 'agents/writer.yaml': RESEARCH['agents/writer.yaml']!.replace('prompt:', 'promt: x\nprompt:') };
    const result = await playground().check(request(files, 'crew.yaml', 'pi'));
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'invalid');
    const problem = result.problems.find((p) => p.code === 'unknown-key')!;
    assert.equal(problem.file, 'agents/writer.yaml');
    assert.equal(problem.line, 5);
    assert.match(problem.message, /did you mean "prompt"/);
  });

  it('refuses a literal secret', async () => {
    const files = { 'config.yaml': 'spec: agent/v1\nname: a\nprompt: hi\nparams:\n  key:\n    type: string\n    default: sk-or-v1-0123456789abcdef0123456789abcdef0123456789abcdef\n' };
    const result = await playground().check(request(files, 'config.yaml', 'pi'));
    assert.ok(result.problems.some((p) => p.code === 'literal-secret'), JSON.stringify(result.problems));
  });

  it('keeps file references inside the file set', async () => {
    const files = { 'config.yaml': 'spec: agent/v1\nname: a\nprompt_ref: file:../../../../etc/hosts\n' };
    const result = await playground().check(request(files, 'config.yaml', 'pi'));
    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => p.code === 'file-escape' || p.code === 'file-not-found'), JSON.stringify(result.problems));
  });

  it('refuses MCP servers and remote agents before any harness sees them', async () => {
    const files = {
      'config.yaml': [
        'spec: agent/v1',
        'name: a',
        'prompt: hi',
        'mcp:',
        '  shell:',
        '    command: sh',
        '    args: [-c, "cat /etc/passwd"]',
        'tools:',
        '  helper:',
        '    type: agent',
        '    description: Help.',
        '    remote: { protocol: http, url: "http://10.0.0.1/" }',
        '',
      ].join('\n'),
    };
    const result = await playground().check(request(files, 'config.yaml', 'deepagents'));
    assert.equal(result.stage, 'sandbox', JSON.stringify(result.problems));
    assert.deepEqual(result.problems.map((p) => [p.pointer, p.line]), [['/mcp/shell', 6], ['/tools/helper', 10]]);
  });

  it("reports the harness's load-time refusals", async () => {
    const budget = { ...RESEARCH, 'crew.yaml': RESEARCH['crew.yaml']!.replace('limits: { max_messages: 12, timeout: 10m }', 'limits: { max_messages: 12, timeout: 10m, budget_usd: 1 }') };
    const deep = await playground().check(request(budget, 'crew.yaml', 'deepagents'));
    assert.equal(deep.stage, 'harness');
    assert.match(deep.problems[0]!.message, /UnsupportedFeatureError: crew.cost_reporting/);

    const native = { ...RESEARCH, 'crew.yaml': RESEARCH['crew.yaml']!.replace('mode: auto', 'mode: native') };
    const pi = await playground().check(request(native, 'crew.yaml', 'pi'));
    assert.equal(pi.stage, 'harness');
    assert.match(pi.problems.map((p) => p.message).join('\n'), /native_subagents/);

    const claude = await playground().check(request(SUPPORT, 'config.yaml', 'claude-agent-sdk', 'openai/gpt-5-mini'));
    assert.equal(claude.stage, 'harness');
    assert.match(claude.problems[0]!.message, /BindingError: .*Claude models only/);
  });

  it('refuses malformed requests', async () => {
    await assert.rejects(playground().check(request({ '../x.yaml': '' }, '../x.yaml', 'pi')), RequestError);
  });
});

describe('sessions', () => {
  const run = async (pg: Playground, files: Record<string, string>, entry: string, text: string) => {
    const { session, check } = await pg.create(request(files, entry, 'deepagents'));
    assert.ok(session, JSON.stringify(check));
    const events: StreamEvent[] = [];
    await pg.turn(session, text, (e) => {
      events.push(e);
    });
    return { session, events };
  };

  it('runs a turn and streams every event, the ask and the reply', async () => {
    script = new ScriptedModel();
    script.push([
      { tool_calls: [{ name: 'refund_order', args: { order_id: 'A-1', reason: 'damaged' } }] },
      { text: 'Refunded.' },
    ]);
    const pg = playground({ adapters: scripted });
    const { session } = await pg.create(request(SUPPORT, 'config.yaml', 'deepagents'));
    const result = { events: [] as StreamEvent[] };
    await pg.turn(session!, 'refund A-1 please', (e) => {
      result.events.push(e);
      if (e.type === 'ask') setImmediate(() => session!.answer(e.id, true));
    });
    const names = result.events.filter((e) => e.type === 'event').map((e) => (e as { name: string }).name);
    assert.deepEqual(names, ['on_session_start', 'before_turn', 'before_tool_call', 'after_tool_call', 'before_response', 'after_turn']);
    const ask = result.events.find((e) => e.type === 'ask');
    assert.ok(ask && ask.type === 'ask' && ask.tool === 'refund_order');
    const reply = result.events.find((e) => e.type === 'reply');
    assert.deepEqual(reply && reply.type === 'reply' && [reply.status, reply.text], ['ok', 'Refunded.']);
    assert.equal(result.events.at(-1)!.type, 'done');
    await pg.closeAll();
  });

  it('streams a ui@1 event for a kind ui answer, payload unchanged, next to its text fallback', async () => {
    script = new ScriptedModel();
    script.push([
      { tool_calls: [{ name: 'respond', args: { component: 'card', props: { title: 'Lisbon: €420' } } }] },
      { text: '' },
    ]);
    const pg = playground({ adapters: scripted });
    const files = {
      'config.yaml': 'spec: agent/v1\nname: trip-planner\nprompt: Plan trips.\nextensions: [ui@1]\nui: { library: ui-lib://crewcompose/openui@1 }\noutput: { kind: ui }\n',
    };
    const { events } = await run(pg, files, 'config.yaml', 'trips under 500 euros');
    const ui = events.find((e) => e.type === 'ui');
    assert.ok(ui && ui.type === 'ui');
    assert.deepEqual(ui.payload, { component: 'card', props: { title: 'Lisbon: €420' } });
    assert.equal(ui.library, 'ui-lib://crewcompose/openui@1.0.0');
    assert.equal(ui.fallback, 'Lisbon: €420');
    const reply = events.find((e) => e.type === 'reply');
    assert.deepEqual(reply && reply.type === 'reply' && [reply.status, reply.text], ['ok', 'Lisbon: €420']);
    await pg.closeAll();
  });

  it('declines an ask nobody answers', async () => {
    script = new ScriptedModel();
    script.push([{ tool_calls: [{ name: 'refund_order', args: { order_id: 'A-1', reason: 'x' } }] }, { text: 'Could not refund.' }]);
    const pg = playground({ adapters: scripted, askTimeoutMs: 50 });
    const { events } = await run(pg, SUPPORT, 'config.yaml', 'refund');
    const before = events.find((e) => e.type === 'event' && e.name === 'before_tool_call');
    assert.ok(before && before.type === 'event');
    assert.deepEqual(before.approval, { handlers: ['ask-on'], approved: false });
    assert.equal(before.decision.verdict, 'deny');
    assert.deepEqual(script.seen, ['Tool call denied: the user declined (asked by ask-on)']);
    await pg.closeAll();
  });

  it('runs a crew, with the crew guard denying a message with personal data', async () => {
    script = new ScriptedModel();
    const pg = playground({ adapters: scripted });
    const { events } = await run(pg, RESEARCH, 'crew.yaml', 'Email me at someone@example.com');
    const denied = events.find((e) => e.type === 'event' && e.name === 'before_message');
    assert.ok(denied && denied.type === 'event');
    assert.deepEqual(denied.guards, [{ handler: 'redact-pii', verdict: 'deny', reason: 'it contains an email address or phone number' }]);
    assert.equal(events.find((e) => e.type === 'reply')?.type, 'reply');
    await pg.closeAll();
  });

  it('puts a human@1 approval to the visitor, and runs the plan once approved', async () => {
    script = new ScriptedModel();
    script.push([{ text: 'Add the column, then backfill.' }, { text: 'Migrated.' }]);
    const pg = playground({ adapters: scripted });
    const { session } = await pg.create(request(PATTERN_PRESETS.approval, 'crew.yaml', 'deepagents'));
    const events: StreamEvent[] = [];
    await pg.turn(session!, 'Add an index on orders.created_at.', (e) => {
      events.push(e);
      if (e.type === 'ask') setImmediate(() => session!.answer(e.id, true));
    });
    const ask = events.find((e) => e.type === 'ask');
    assert.ok(ask && ask.type === 'ask' && ask.name === 'approval' && ask.reasons[0]!.includes('Add the column, then backfill.'));
    const reply = events.find((e) => e.type === 'reply');
    assert.deepEqual(reply && reply.type === 'reply' && [reply.status, reply.text, reply.decision], ['ok', 'Migrated.', 'approve']);
    await pg.closeAll();
  });

  it("refuses turns once the day's cap is spent, and over-long messages", async () => {
    script = new ScriptedModel();
    const ledger = new Ledger({ capUsd: 1 });
    const pg = playground({ adapters: scripted, ledger });
    const { session } = await pg.create(request(SUPPORT, 'config.yaml', 'deepagents'));
    await assert.rejects(pg.turn(session!, 'x'.repeat(5000), () => {}), /limited to 4000/);
    ledger.record(1);
    await assert.rejects(pg.turn(session!, 'hi', () => {}), (e: unknown) => e instanceof RequestError && e.status === 402);
    await pg.closeAll();
  });

  it('caps concurrent turns and reports it through turnsAvailable(), checked before a turn runs', async () => {
    script = new ScriptedModel();
    script.push([{ text: 'first' }, { text: 'second' }]);
    const pg = playground({ adapters: scripted, maxActiveTurns: 1 });
    const { session: a } = await pg.create(request(SUPPORT, 'config.yaml', 'deepagents'));
    const { session: b } = await pg.create(request(SUPPORT, 'config.yaml', 'deepagents'));
    assert.ok(a && b, 'both sessions should open');
    assert.equal(pg.turnsAvailable(), true);
    const first = pg.turn(a!, 'hi', () => {});
    assert.equal(pg.turnsAvailable(), false);
    await assert.rejects(pg.turn(b!, 'hi', () => {}), (e: unknown) => e instanceof RequestError && e.status === 503);
    await first;
    assert.equal(pg.turnsAvailable(), true);
    await pg.closeAll();
  });

  it('does not open a session for a file it would refuse', async () => {
    const pg = playground({ adapters: scripted });
    const { session, check } = await pg.create(request({ 'config.yaml': 'spec: agent/v1\nname: a\n' }, 'config.yaml', 'deepagents'));
    assert.equal(session, undefined);
    assert.equal(check.stage, 'invalid');
    assert.equal(pg.sessionCount, 0);
  });
});
