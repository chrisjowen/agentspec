import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { ResolvedAgent } from '../src/index.ts';
import {
  BindingError,
  capabilityTable,
  createAgent,
  globMatch,
  HandlerRegistry,
  loadAgent,
  matches,
  ParamsError,
  partsUsed,
  selectModel,
  validateParams,
} from '../src/index.ts';
import { ScriptedModel } from '../src/conformance/index.ts';
import { InMemoryMemoryProvider } from '../src/memory/providers.ts';
import { MemorySessionStore } from '../src/sessions/memory.ts';
import { referenceAdapter, referenceCapabilities } from './reference-adapter.ts';
import { exampleHandlers, registry, ROOT, tempDir } from './helpers.ts';

describe('globs', () => {
  it('matches whole names, case-sensitively', () => {
    assert.ok(globMatch('shell.*', 'shell.rm'));
    assert.ok(globMatch('*', ''));
    assert.ok(globMatch('*.create*', 'github.create_issue'));
    assert.ok(globMatch('e?ho', 'echo'));
    assert.ok(!globMatch('e?ho', 'eho'));
    assert.ok(!globMatch('Shell.*', 'shell.rm'));
    assert.ok(!globMatch('shell', 'shell.rm'));
    assert.ok(globMatch('a+b(c)', 'a+b(c)'), 'regex characters are literal');
  });

  it('never matches a key the event does not involve', () => {
    const session = { id: 's', agent: 'a', params: {} };
    assert.ok(!matches({ tool: ['*'] }, { name: 'before_turn', data: {}, session } as never));
    assert.ok(matches({ tool: ['echo'], mcp: ['fs'] }, { tool: 'echo', mcp: 'fs' }));
    assert.ok(!matches({ tool: ['echo'], mcp: ['fs'] }, { tool: 'echo' }));
  });
});

describe('selectModel', () => {
  const catalog = { small: { model: 's', contextWindow: 8_000 }, big: { model: 'b', contextWindow: 200_000 }, unknown: { model: 'u' } };
  it('takes the first family it can serve', () => {
    assert.deepEqual(selectModel({ prefer: ['nope', 'big', 'small'] }, catalog, { harness: 'h', defaultFamily: 'small' }), { family: 'big', model: 'b', substituted: false });
  });
  it('skips families below min_context or with an unknown window', () => {
    assert.equal(selectModel({ prefer: ['small', 'unknown', 'big'], minContext: 100_000 }, catalog, { harness: 'h', defaultFamily: 'small' }).family, 'big');
  });
  it('refuses rather than substituting', () => {
    assert.throws(() => selectModel({ prefer: ['nope'] }, catalog, { harness: 'h', defaultFamily: 'small' }), BindingError);
  });
  it('records a host override as a substitution', () => {
    assert.deepEqual(selectModel({ prefer: ['nope'] }, catalog, { harness: 'h', defaultFamily: 'small', override: 'x' }), { family: 'override', model: 'x', substituted: true });
  });
});

describe('validateParams', () => {
  const agent = { params: { repo: { type: 'string' }, strict: { type: 'boolean', default: false } } } as unknown as ResolvedAgent;
  it('applies defaults', () => {
    assert.deepEqual(validateParams(agent, { repo: 'a/b' }), { repo: 'a/b', strict: false });
  });
  it('requires params without a default and rejects unknown ones', () => {
    assert.throws(() => validateParams(agent, { other: 1 }), (error: unknown) => {
      assert.ok(error instanceof ParamsError);
      assert.deepEqual(error.problems, ['unknown param "other"', 'param "repo" is required']);
      return true;
    });
  });
  it('validates values against their schemas', () => {
    assert.throws(() => validateParams(agent, { repo: 1 }), ParamsError);
  });
});

describe('createAgent', () => {
  it('fails when a secret a server needs is missing', async () => {
    const dir = tempDir({
      'config.yaml': 'spec: agent/v1\nname: a\nprompt: a\nmcp:\n  s:\n    url: https://mcp.example.com\n    headers: { Authorization: "Bearer ${secret:NOPE}" }\n',
    });
    const adapter = { ...referenceAdapter(new ScriptedModel()), prepare() {} };
    await assert.rejects(createAgent(join(dir, 'config.yaml'), { adapter, secrets: () => undefined }), /cannot start: missing secrets NOPE \(mcp\.s\)/);
  });

  it('keeps placeholders in the definition and fills secrets per session', async () => {
    const dir = tempDir({
      'config.yaml': 'spec: agent/v1\nname: a\nprompt: a\nmcp:\n  s:\n    url: https://mcp.example.com\n    headers: { Authorization: "Bearer ${secret:TOKEN}" }\n',
    });
    let filled: unknown;
    const adapter = {
      ...referenceAdapter(new ScriptedModel()),
      prepare() {},
      async createSession(plan: { mcp: unknown }) {
        filled = plan.mcp;
        return { send: async () => ({ text: '' }), close: async () => {} };
      },
    };
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter, secrets: (name) => (name === 'TOKEN' ? 'xyz' : undefined) });
    await (await agent.startSession()).close();
    assert.equal(agent.definition.mcp[0]?.transport === 'http' ? agent.definition.mcp[0].headers.Authorization : undefined, 'Bearer ${secret:TOKEN}');
    assert.deepEqual((filled as { headers: Record<string, string> }[])[0]?.headers, { Authorization: 'Bearer xyz' });
  });

  it('passes the handler catalogue to the loader', async () => {
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: a\nprompt: a\nhooks:\n  before_turn: [{ handler: nope }]\n' });
    await assert.rejects(createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(new ScriptedModel()), handlers: new HandlerRegistry() }), /unknown handler/);
  });
});

describe('capabilities', () => {
  it('lists the parts an agent uses', async () => {
    const agent = await loadAgent(join(ROOT, 'examples/reviewer/config.yaml'), { registry, handlers: exampleHandlers() });
    const parts = new Set(partsUsed(agent).map((p) => p.part));
    for (const part of ['prompt', 'model.prefer', 'model.reasoning', 'model.min_context', 'params', 'tools.function', 'tools.toolset', 'tools.agent', 'skills', 'events.tool', 'events.response']) {
      assert.ok(parts.has(part as never), part);
    }
  });

  it('renders a Markdown table', () => {
    const table = capabilityTable(referenceCapabilities);
    assert.match(table, /^\| Part \| Support \| How \|\n\| --- \| --- \| --- \|\n\| `prompt` \/ `prompt_ref` \| native \|/);
    assert.equal(table.split('\n').length, 42);
  });
});

describe('observe', () => {
  it('reports every evaluated event with each guard verdict, the approval and each hook', async () => {
    const dir = tempDir({
      'config.yaml': [
        'spec: agent/v1',
        'name: a',
        'prompt: a',
        'tools:',
        '  refund:',
        '    type: function',
        '    description: Refund.',
        '    parameters: { type: object, properties: {} }',
        'hooks:',
        '  after_tool_call: [{ handler: audit }]',
        'guards:',
        '  before_tool_call:',
        '    - { handler: fine }',
        '    - { handler: careful, match: { tool: refund } }',
        '',
      ].join('\n'),
    });
    const model = new ScriptedModel();
    model.push([{ tool_calls: [{ name: 'refund', args: {} }] }, { text: 'done' }]);
    const traces: import('../src/index.ts').PolicyTrace[] = [];
    const handlers = new HandlerRegistry()
      .guard('fine', () => 'allow')
      .guard('careful', () => ({ verdict: 'ask', reason: 'money' }))
      .hook('audit', () => {
        throw new Error('disk full');
      });
    const agent = await createAgent(join(dir, 'config.yaml'), {
      adapter: referenceAdapter(model),
      handlers,
      tools: { refund: () => 'refunded' },
      approve: () => true,
      onHookError: () => {},
      observe: (trace) => {
        traces.push(trace);
        throw new Error('observers cannot break a run');
      },
    });
    const result = await agent.run('refund please');
    assert.equal(result.status, 'ok');
    assert.deepEqual(
      traces.map((t) => t.event.name),
      ['on_session_start', 'before_turn', 'before_tool_call', 'after_tool_call', 'before_response', 'after_turn', 'on_session_end'],
    );
    const before = traces[2]!;
    assert.equal(before.event.tool, 'refund');
    assert.deepEqual(before.guards, [
      { handler: 'fine', verdict: 'allow' },
      { handler: 'careful', verdict: 'ask', reason: 'money' },
    ]);
    assert.deepEqual(before.approval, { handlers: ['careful'], approved: true });
    assert.deepEqual(before.decision, { verdict: 'allow', asked: true });
    assert.deepEqual(traces[3]!.hooks, [{ handler: 'audit', ok: false, error: 'disk full' }]);
    assert.equal(traces[1]!.event.data.input, 'refund please');
  });

  it('reports a guard that throws as an error verdict', async () => {
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: a\nprompt: a\nguards:\n  before_turn: [{ handler: broken }]\n' });
    const traces: import('../src/index.ts').PolicyTrace[] = [];
    const agent = await createAgent(join(dir, 'config.yaml'), {
      adapter: referenceAdapter(new ScriptedModel()),
      handlers: new HandlerRegistry().guard('broken', () => {
        throw new Error('boom');
      }),
      observe: (trace) => traces.push(trace),
    });
    const result = await agent.run('hi');
    assert.equal(result.status, 'denied');
    const turn = traces.find((t) => t.event.name === 'before_turn')!;
    assert.deepEqual(turn.guards, [{ handler: 'broken', verdict: 'error', reason: 'guard "broken" failed: boom' }]);
    assert.equal(turn.decision.verdict, 'deny');
  });
});

describe('session turns', () => {
  /** A harness that answers each input with `reply(input)`, reporting a cost, and records every input it was sent. */
  function costing(reply: (input: string) => string) {
    const inputs: string[] = [];
    const adapter = {
      ...referenceAdapter(new ScriptedModel()),
      async createSession() {
        return { send: async (input: string) => (inputs.push(input), { text: reply(input), costUsd: 0.5 }), close: async () => {} };
      },
    };
    return { adapter, inputs };
  }

  it('keeps the reported cost on a turn whose response before_response withheld', async () => {
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: a\nprompt: a\nguards:\n  before_response: [{ handler: no }]\n' });
    const { adapter } = costing(() => 'secret');
    const sessions = new MemorySessionStore();
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter, sessions, handlers: new HandlerRegistry().guard('no', () => ({ verdict: 'deny', reason: 'withheld' })) });
    const session = await agent.startSession();
    const result = await session.turn('hi');
    assert.equal(result.status, 'withheld');
    assert.equal(result.status === 'withheld' ? result.costUsd : undefined, 0.5);
    const [turn] = (await sessions.load(session.id))!.turns;
    assert.deepEqual([turn?.status, turn?.costUsd, turn?.output], ['withheld', 0.5, undefined]);
  });

  it('tells the model, once, with the next input, which write: auto facts before_memory_write refused', async () => {
    const dir = tempDir({
      'config.yaml': [
        'spec: agent/v1',
        'name: a',
        'prompt: a',
        'memory:',
        '  notes: { provider: mem, scope: user, read: tool, write: auto }',
        'guards:',
        '  before_memory_write: [{ handler: no-addresses }]',
      ].join('\n'),
    });
    const memory = new InMemoryMemoryProvider({ extract: (input) => (input.startsWith('remember:') ? [input.slice(9).trim(), 'Likes tea.'] : []) });
    const handlers = new HandlerRegistry()
      .memory('mem', memory)
      .guard('no-addresses', (e) => (String(e.data.text).includes('Street') ? { verdict: 'deny', reason: 'no addresses' } : 'allow'));
    const { adapter, inputs } = costing(() => 'ok');
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter, handlers });
    const session = await agent.startSession({ identity: { user: 'u1' } });
    await session.turn('remember: Lives on Main Street.');
    await session.turn('second');
    await session.turn('third');
    assert.deepEqual(memory.all().map((item) => item.text), ['Likes tea.']);
    assert.equal(inputs[0], 'remember: Lives on Main Street.');
    assert.equal(inputs[1], '<memory-write-denied source="memory:notes">\n- Lives on Main Street.: no addresses\n</memory-write-denied>\n\nsecond');
    assert.equal(inputs[2], 'third');
  });
});
