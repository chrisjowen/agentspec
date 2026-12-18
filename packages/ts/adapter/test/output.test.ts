import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { HarnessAdapter, HarnessTurn, SessionPlan } from '../src/adapter.ts';
import { assertSupported, createAgent, HandlerRegistry, typedChoice } from '../src/index.ts';
import type { Part } from '../src/media.ts';
import { inlineRefs } from '../src/output.ts';
import { treeComponents, treeFallback } from '../src/ui.ts';
import { typedVerdict } from '../src/workflow/gates.ts';
import { referenceCapabilities, referenceCrew } from './reference-adapter.ts';
import { registry, tempDir } from './helpers.ts';
import { crewOf, fakeHarness, ITEMS, SUPERVISOR } from './workflow-helpers.ts';

const VERDICT = 'output:\n  schema: { type: object, required: [verdict], properties: { verdict: { enum: [pass, fail] }, note: { type: string } } }\n';

/** A harness with native structured output: each turn answers the next scripted value as `output`. */
function nativeHarness(values: unknown[], plans: SessionPlan[], inputs: string[]): HarnessAdapter {
  const native = { support: 'native' as const, note: 'native' };
  return {
    id: 'native',
    capabilities: { ...referenceCapabilities, 'output.json': native, 'output.ui': native },
    crew: referenceCrew,
    prepare() {},
    async createSession(plan) {
      plans.push(plan);
      return {
        send: async (input) => {
          inputs.push(input);
          return { text: 'answered', output: values.shift() };
        },
        async close() {},
      };
    },
  };
}

describe('declared output (§5.2)', () => {
  it('takes a native harness\'s value, without a respond tool, and asks again with the errors', async () => {
    const dir = tempDir({ 'config.yaml': `spec: agent/v1\nname: a\nprompt: Review.\n${VERDICT}` });
    const plans: SessionPlan[] = [];
    const inputs: string[] = [];
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter: nativeHarness([{ verdict: 'maybe' }, { verdict: 'pass' }], plans, inputs) });
    const result = await agent.run('review');
    assert.equal(result.status, 'ok');
    assert.deepEqual(result.status === 'ok' && result.output, { verdict: 'pass' });
    assert.equal(plans[0]!.output?.emulated, false);
    assert.ok(!plans[0]!.tools.some((t) => t.name === 'respond'));
    assert.match(inputs[1]!, /did not match the declared output[\s\S]*\/verdict/);
  });

  it('refuses an agent whose output kind the harness cannot carry', async () => {
    const dir = tempDir({ 'config.yaml': `spec: agent/v1\nname: a\nprompt: Review.\n${VERDICT}` });
    const adapter = nativeHarness([], [], []);
    const none = { support: 'unsupported' as const, note: 'no structured output' };
    const capabilities = { ...adapter.capabilities, 'output.json': none };
    const refusing: HarnessAdapter = { ...adapter, capabilities, prepare: (agent) => assertSupported('native', agent, capabilities) };
    await assert.rejects(createAgent(join(dir, 'config.yaml'), { adapter: refusing }), /output\.json at \/output: no structured output/);
  });

  async function agentWithScriptedTurns(turns: HarnessTurn[]) {
    const dir = tempDir({ 'config.yaml': `spec: agent/v1\nname: a\nprompt: Review.\nio: { output: { image: true } }\n${VERDICT}` });
    const native = { support: 'native' as const, note: 'native' };
    const adapter: HarnessAdapter = {
      id: 'native',
      capabilities: { ...referenceCapabilities, 'output.json': native, 'output.ui': native },
      crew: referenceCrew,
      prepare() {},
      async createSession() {
        return { send: async () => turns.shift()!, async close() {} };
      },
    };
    return createAgent(join(dir, 'config.yaml'), { adapter });
  }

  it('carries the accepted retry\'s files, not the rejected attempt\'s, and checks them against io.output', async () => {
    const fileA: Part = { type: 'file', media_type: 'image/png', data: new Uint8Array([1]) };
    const fileB: Part = { type: 'file', media_type: 'image/png', data: new Uint8Array([2]) };
    const agent = await agentWithScriptedTurns([
      { text: 'first', output: { verdict: 'maybe' }, parts: [{ type: 'text', text: 'first' }, fileA] },
      { text: 'second', output: { verdict: 'pass' }, parts: [{ type: 'text', text: 'second' }, fileB] },
    ]);
    const result = await agent.run('review');
    assert.equal(result.status, 'ok');
    assert.deepEqual(result.status === 'ok' && result.output, { verdict: 'pass' });
    assert.deepEqual(result.status === 'ok' ? result.parts?.filter((p) => p.type === 'file') : undefined, [fileB]);
  });

  it('drops the rejected attempt\'s files when the accepted retry carries none', async () => {
    const fileA: Part = { type: 'file', media_type: 'image/png', data: new Uint8Array([1]) };
    const agent = await agentWithScriptedTurns([
      { text: 'first', output: { verdict: 'maybe' }, parts: [{ type: 'text', text: 'first' }, fileA] },
      { text: 'second', output: { verdict: 'pass' } },
    ]);
    const result = await agent.run('review');
    assert.equal(result.status, 'ok');
    assert.deepEqual(result.status === 'ok' && result.output, { verdict: 'pass' });
    assert.deepEqual(result.status === 'ok' ? result.parts?.filter((p) => p.type === 'file') : undefined, []);
  });

  it('shows the before_response guards the typed value', async () => {
    const dir = tempDir({ 'config.yaml': `spec: agent/v1\nname: a\nprompt: Review.\n${VERDICT}guards:\n  before_response: [{ handler: no-fail }]\n` });
    const handlers = new HandlerRegistry().guard('no-fail', (event) => ((event.data.output as { verdict?: string })?.verdict === 'fail' ? 'deny' : 'allow'));
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter: nativeHarness([{ verdict: 'fail' }], [], []), handlers });
    assert.equal((await agent.run('review')).status, 'withheld');
  });
});

describe('the emulated respond tool', () => {
  it('inlines local references, leaving deep recursion open', () => {
    const node = { type: 'object', properties: { kids: { type: 'array', items: { $ref: '#/$defs/node' } } } };
    const inlined = inlineRefs({ $ref: '#/$defs/node', $defs: { node } }) as Record<string, any>;
    assert.equal(inlined.type, 'object');
    assert.equal(inlined.properties.kids.items.properties.kids.items.type, 'object');
    assert.ok(!JSON.stringify(inlined).includes('$ref'));
    assert.ok(!('$defs' in inlined));
  });
});

describe('ui trees', () => {
  const library = { spec: 'ui-library/v1' as const, id: 'l', version: '1.0.0', schema: {}, tree: { component: 'type', children: ['items', 'slots/*'] }, components: { card: { fallback: '{{title}}' }, note: { fallback: '{{missing}}' } } };
  const tree = { type: 'card', title: 'A', items: [{ type: 'x.custom', slots: { a: { type: 'card', title: 'B' }, b: [{ type: 'note' }] } }] };

  it('walks by the library\'s own rules, custom components included', () => {
    assert.deepEqual(treeComponents(library, tree), ['card', 'x.custom', 'card', 'note']);
  });

  it('reads fallbacks from the catalogue, skipping templates that read missing fields', () => {
    assert.equal(treeFallback(library, tree), 'A\nB');
  });
});

describe('typed verdicts', () => {
  it('reads verdict, then decision', () => {
    assert.equal(typedChoice({ verdict: 'pass' }), 'pass');
    assert.equal(typedChoice({ decision: 'approve' }, ['approve']), 'approve');
    assert.equal(typedChoice({ verdict: 'maybe' }, ['pass', 'fail']), undefined);
    assert.equal(typedChoice('pass'), undefined);
  });

  it('a gate decider\'s typed verdict', () => {
    assert.deepEqual(typedVerdict({ verdict: 'fix', reason: 'tests', instructions: 'add one' }), { verdict: 'fix', reason: 'tests', instructions: 'add one' });
    assert.equal(typedVerdict({ verdict: 'ok' }), undefined);
  });
});

describe('crew/v2 step values', () => {
  it('carry the typed output, so when: routes on its fields', async () => {
    const reply = async (_input: string, plan: SessionPlan) => {
      await plan.tools.find((t) => t.name === 'respond')!.invoke({ verdict: 'fail', note: 'missing tests' });
      return 'Reviewed.';
    };
    const crew = await crewOf(
      `${SUPERVISOR}templates: { reviewer: { agent: file:./reviewer.yaml } }
commands:
${ITEMS}workflows:
  work:
    stages:
      - { id: review, do: template:reviewer, prompt: review, as: review }
      - { id: fixed, do: template:reviewer, prompt: "fix {{review.output.note}}", as: fixed, when: { path: review.output.verdict, equals: fail } }
`,
      { adapter: fakeHarness(reply), registry },
      { 'reviewer.yaml': `spec: agent/v1\nname: reviewer\nprompt: Review.\n${VERDICT}` },
    );
    const record = await crew.run('work', {});
    assert.equal(record.status, 'done', record.error);
    assert.deepEqual((record.bindings.review as { output: unknown }).output, { verdict: 'fail', note: 'missing tests' });
    assert.ok(record.bindings.fixed, 'the fix stage ran because review.output.verdict was fail');
  });
});
