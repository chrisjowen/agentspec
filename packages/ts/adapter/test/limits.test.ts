import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { BindingError, createAgent, HandlerRegistry, UnsupportedFeatureError, type PolicyEvent, type ToolContext } from '../src/index.ts';
import { ScriptedModel } from '../src/conformance/index.ts';
import { referenceAdapter } from './reference-adapter.ts';
import { tempDir } from './helpers.ts';

const echo = { echo: (args: Record<string, unknown>) => `echo: ${String(args.text)}` };

describe('limits in the runtime', () => {
  it('counts what a sub-agent spends against the calling session', async () => {
    const dir = tempDir({
      'config.yaml': [
        'spec: agent/v1',
        'name: parent',
        'prompt: Delegate.',
        'limits: { tokens: { input: 100 } }',
        'tools:',
        '  helper: { type: agent, description: Helps., ref: file:./helper.yaml }',
      ].join('\n'),
      'helper.yaml': 'spec: agent/v1\nname: helper\nprompt: Help.\n',
    });
    const model = new ScriptedModel();
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(model) });
    const session = await agent.startSession();
    model.push([
      { tool_calls: [{ name: 'helper', args: { prompt: 'Read everything.' } }], usage: { input: 10 } },
      { text: 'Read it all.', usage: { input: 150, output: 20, cost_usd: 0.5 } },
      { text: 'never reached' },
    ]);
    const result = await session.turn('Go.');
    assert.equal(result.status, 'limit-exceeded');
    assert.equal(result.status === 'limit-exceeded' ? result.limit : undefined, 'tokens.input');
    assert.deepEqual(session.counters.tokens, { input: 160, output: 20, total: 180 });
    assert.equal(session.counters.costUsd, 0.5);
    assert.equal(model.pending, 1);
    await session.close();
  });

  it('tells on_session_end why the session ended, with its counters', async () => {
    const seen: PolicyEvent[] = [];
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: a\nprompt: Hi.\nlimits: { max_turns: 1, on_exceeded: end_session }\nhooks:\n  on_session_end: [{ handler: watch }]\n' });
    const model = new ScriptedModel();
    const handlers = new HandlerRegistry().hook('watch', (event) => {
      seen.push(event);
    });
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(model), handlers });
    const session = await agent.startSession();
    model.push([{ text: 'Hi.' }]);
    assert.equal((await session.turn('one')).status, 'ok');
    const second = await session.turn('two');
    assert.deepEqual([second.status, second.ended], ['limit-exceeded', true]);
    await session.close();
    assert.equal(seen[0]?.data.reason, 'limit-exceeded');
    assert.equal((seen[0]?.data.counters as { turns: number }).turns, 1);
  });

  it('reports the counters on every ok turn', async () => {
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: a\nprompt: Hi.\ntools:\n  echo: { type: function, description: Echo. }\n' });
    const model = new ScriptedModel();
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(model), tools: echo });
    model.push([{ tool_calls: [{ name: 'echo', args: { text: 'x' } }], usage: { input: 5, output: 1 } }, { text: 'Done.', usage: { input: 7, output: 2 } }]);
    const result = await agent.run('go');
    assert.equal(result.status, 'ok');
    if (result.status !== 'ok') return;
    assert.deepEqual({ ...result.counters, elapsedMs: 0 }, { turns: 1, steps: 2, toolCalls: 1, tokens: { input: 12, output: 3, total: 15 }, costUsd: 0, elapsedMs: 0 });
  });

  it('refuses a budget on a harness that does not report cost (limit-unsupported)', async () => {
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: a\nprompt: Hi.\nlimits: { budget_usd: 1 }\n' });
    const adapter = { ...referenceAdapter(new ScriptedModel()), crew: { ...referenceAdapter(new ScriptedModel()).crew, cost_reporting: false } };
    await assert.rejects(createAgent(join(dir, 'config.yaml'), { adapter }), (error: unknown) => {
      assert.ok(error instanceof UnsupportedFeatureError);
      assert.deepEqual(error.issues.map((i) => [i.code, i.part]), [['limit-unsupported', 'limits.budget_usd']]);
      return true;
    });
  });

  it('refuses a crew override that adds a budget the harness cannot count', async () => {
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: a\nprompt: Hi.\n' });
    const adapter = { ...referenceAdapter(new ScriptedModel()), crew: { ...referenceAdapter(new ScriptedModel()).crew, cost_reporting: false } };
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter });
    assert.throws(() => agent.plan({ limits: { budget_usd: 1 } }), UnsupportedFeatureError);
  });

  it('a crew override tightens the agent limits', async () => {
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: a\nprompt: Hi.\nlimits: { max_turns: 5, max_steps: 3 }\n' });
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(new ScriptedModel()) });
    const plan = agent.plan({ limits: { max_turns: 9, max_steps: 1, max_tool_calls: 2 } });
    assert.ok(plan.limits.spec !== undefined);
    assert.deepEqual(plan.limits.spec?.caps, { max_turns: 5, max_steps: 1, max_tool_calls: 2 });
  });

  it('counts a sub-agent\'s spend even when its own before_response guard withholds the answer', async () => {
    const dir = tempDir({
      'config.yaml': [
        'spec: agent/v1',
        'name: parent',
        'prompt: Delegate.',
        'tools:',
        '  helper: { type: agent, description: Helps., ref: file:./helper.yaml }',
      ].join('\n'),
      'helper.yaml': ['spec: agent/v1', 'name: helper', 'prompt: Help.', 'guards:', '  before_response: [{ handler: deny }]'].join('\n'),
    });
    const model = new ScriptedModel();
    const handlers = new HandlerRegistry().guard('deny', () => 'deny');
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(model), handlers });
    const session = await agent.startSession();
    model.push([{ tool_calls: [{ name: 'helper', args: { prompt: 'Go.' } }] }, { text: 'never seen', usage: { cost_usd: 0.2 } }, { text: 'Done.' }]);
    const result = await session.turn('Go.');
    assert.equal(result.status, 'ok');
    // The sub-agent's own answer was withheld, but what it cost still rolled into the parent.
    assert.equal(session.counters.costUsd, 0.2);
    await session.close();
  });

  it("a wall-clock limit cancels an in-flight sub-agent's own tool call too", async () => {
    const dir = tempDir({
      'config.yaml': [
        'spec: agent/v1',
        'name: parent',
        'prompt: Delegate.',
        'limits: { turn_timeout: 50ms }',
        'tools:',
        '  helper: { type: agent, description: Helps., ref: file:./helper.yaml }',
      ].join('\n'),
      'helper.yaml': [
        'spec: agent/v1',
        'name: helper',
        'prompt: Sleep.',
        'tools:',
        '  sleep: { type: function, description: Sleeps., parameters: { type: object, properties: { ms: { type: number } }, required: [ms] } }',
      ].join('\n'),
    });
    let cancelled = false;
    const sleep = (args: Record<string, unknown>, context: ToolContext) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, Number(args.ms));
        context.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          cancelled = true;
          reject(new Error('cancelled'));
        });
      });
    const model = new ScriptedModel();
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(model), tools: { sleep } });
    const session = await agent.startSession();
    model.push([
      { tool_calls: [{ name: 'helper', args: { prompt: 'Go.' } }] },
      { tool_calls: [{ name: 'sleep', args: { ms: 5000 } }] },
      { text: 'never reached' },
      { text: 'never reached' },
    ]);
    const result = await session.turn('Go.');
    assert.equal(result.status, 'limit-exceeded');
    assert.equal(result.status === 'limit-exceeded' ? result.limit : undefined, 'turn_timeout');
    assert.equal(cancelled, true);
    await session.close();
  });

  it('a host cancellation on an agent with no limits propagates as itself, not a fabricated turn_timeout', async () => {
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: a\nprompt: Hi.\n' });
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(new ScriptedModel()) });
    const session = await agent.startSession();
    const controller = new AbortController();
    const reason = new Error('host stopped');
    controller.abort(reason);
    await assert.rejects(session.turn('go', { signal: controller.signal }), (error: unknown) => error === reason);
    assert.equal(session.ended, false);
    await session.close();
  });
});

describe('context policy in the runtime', () => {
  it('needs every named summariser registered', async () => {
    const dir = tempDir({
      'config.yaml': 'spec: agent/v1\nname: a\nprompt: Hi.\nmodel:\n  context: { strategy: compact, summarizer: { handler: summarise } }\n',
    });
    await assert.rejects(createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(new ScriptedModel()) }), BindingError);
    await createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(new ScriptedModel()), summarizers: { summarise: () => 'summary' } });
  });

  it('refuses to bind model.fallback on a harness that marks it unsupported, instead of dropping the policy', async () => {
    const model = new ScriptedModel();
    const base = referenceAdapter(model);
    const adapter = { ...base, capabilities: { ...base.capabilities, 'model.fallback': { support: 'unsupported' as const, note: '' } } };
    const dir = tempDir({
      'config.yaml': 'spec: agent/v1\nname: a\nprompt: Hi.\nmodel:\n  prefer: [primary]\n  fallback: [{ on: [unavailable], to: [secondary] }]\n',
    });
    await assert.rejects(createAgent(join(dir, 'config.yaml'), { adapter }), (error: unknown) => error instanceof UnsupportedFeatureError && /model\.fallback/.test(error.message));
  });

  it('refuses to bind model.context on a harness that marks it unsupported, instead of dropping the policy', async () => {
    const model = new ScriptedModel();
    const base = referenceAdapter(model);
    const adapter = { ...base, capabilities: { ...base.capabilities, 'model.context': { support: 'unsupported' as const, note: '' } } };
    const dir = tempDir({
      'config.yaml': 'spec: agent/v1\nname: a\nprompt: Hi.\nmodel:\n  context: { strategy: truncate, at: 500 }\n',
    });
    await assert.rejects(createAgent(join(dir, 'config.yaml'), { adapter }), (error: unknown) => error instanceof UnsupportedFeatureError && /model\.context/.test(error.message));
  });
});
