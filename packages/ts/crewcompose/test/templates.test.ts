import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createLock } from '../src/lock.ts';
import { ConditionError, normaliseCondition, parseCondition, renderString, renderText, test as holds } from '../src/template.ts';
import { validateAgent } from '../src/validate.ts';
import { agent, at, memoryRegistry, tempDir } from './helpers.ts';

const params = { tier: { type: 'string', default: 'free' }, budget: { type: 'number', default: 5 } };

describe('when: shorthand', () => {
  it('parses each comparison into the structured form crew/v2 uses', () => {
    assert.deepEqual(parseCondition("params.tier in ['gold', \"platinum\"]"), { path: 'params.tier', in: ['gold', 'platinum'] });
    assert.deepEqual(parseCondition('params.tier not in [ "free" ]'), { path: 'params.tier', not_in: ['free'] });
    assert.deepEqual(parseCondition("params.tier == 'gold'"), { path: 'params.tier', equals: 'gold' });
    assert.deepEqual(parseCondition('params.budget != 0'), { not: { path: 'params.budget', equals: 0 } });
    assert.deepEqual(parseCondition('params.flags.beta == true'), { path: 'params.flags.beta', equals: true });
    assert.deepEqual(parseCondition('params.limit in [1, -2.5, null]'), { path: 'params.limit', in: [1, -2.5, null] });
  });

  it('refuses anything that is not one comparison', () => {
    for (const bad of ['params.tier', "params.tier = 'gold'", 'params.tier == gold', 'params.tier in []', 'params.tierin [1]', "params.tier == 'a' or 1", "params.tier == 'open"]) {
      assert.throws(() => parseCondition(bad), ConditionError, bad);
    }
  });

  it('parses strings nested in all, any and not', () => {
    const condition = normaliseCondition({ all: ["params.tier == 'gold'", { not: 'params.budget == 0' }] });
    assert.ok(holds(condition, { params: { tier: 'gold', budget: 3 } }));
    assert.ok(!holds(condition, { params: { tier: 'gold', budget: 0 } }));
  });
});

describe('agent templates', () => {
  it('fills only {{params...}} holes, leaving other braces as written', () => {
    const roots = new Set(['params']);
    assert.equal(renderText('{{params.tier}} and {{ other }}', { params: { tier: 'gold' } }, roots), 'gold and {{ other }}');
    assert.equal(renderString('{{params.budget}}', { params: { budget: 5 } }, roots), 5);
  });

  it('accepts templates and conditions over declared params', async () => {
    const result = await validateAgent(
      agent({
        prompt: 'Plan {{params.tier}}; JSON looks like {{ "a": 1 }}.',
        params,
        tools: { t: { type: 'function', description: 'Spend up to {{params.budget}}.', when: "params.tier in ['gold', 'platinum']" } },
        mcp: { s: { url: 'https://x.example', headers: { 'X-Tier': '{{params.tier}}' }, when: { path: 'params.tier', equals: 'gold' } } },
        skills: ['skills://a/b', { ref: 'skills://a/c', when: "params.tier != 'free'" }],
        guards: { before_turn: [{ handler: 'h', with: { max: '{{params.budget}}' }, when: { any: ["params.tier == 'free'", 'params.budget == 0'] }, optional: true }] },
      }),
    );
    assert.deepEqual(result.diagnostics, []);
  });

  const invalid: [string, Record<string, unknown>, string, string][] = [
    ['a template reading an undeclared param', { prompt: 'Hi {{params.nme}}', params: { name: { type: 'string' } } }, 'unknown-param', '/prompt'],
    ['a template with an expression', { prompt: 'Hi {{params.a + 1}}', params }, 'interpolation', '/prompt'],
    ['an undeclared param in a tool description', { params, tools: { t: { type: 'function', description: '{{params.x}}' } } }, 'unknown-param', '/tools/t/description'],
    ['an undeclared param in an MCP header', { params, mcp: { s: { url: 'https://x.example', headers: { 'X-A': '{{params.x}}' } } } }, 'unknown-param', '/mcp/s/headers/X-A'],
    ['an undeclared param in a with: value', { params, hooks: { before_turn: [{ handler: 'h', with: { a: ['{{params.x}}'] } }] } }, 'unknown-param', '/hooks/before_turn/0/with/a/0'],
    ['a malformed when: string', { params, tools: { t: { type: 'function', description: 'd', when: 'params.tier ~ 3' } } }, 'condition', '/tools/t/when'],
    ['a when: reading an undeclared param', { params, skills: [{ ref: 'skills://a/b', when: "params.plan == 'x'" }] }, 'unknown-param', '/skills/0/when'],
    ['a when: reading something other than params', { params, tools: { t: { type: 'function', description: 'd', when: { path: 'session.id', exists: true } } } }, 'unknown-param', '/tools/t/when'],
    ['a malformed structured when:', { params, mcp: { s: { command: 'x', when: { path: 'params.tier' } } } }, 'schema', '/mcp/s/when'],
    ['a guard with when: but no optional: true', { params, guards: { before_turn: [{ handler: 'h', when: "params.tier == 'free'" }] } }, 'required-guard', '/guards/before_turn/0/when'],
    ['a guard set use with when: but no optional: true', { params, guards: { before_turn: [{ use: 'guardsets://a/b', when: "params.tier == 'free'" }] } }, 'required-guard', '/guards/before_turn/0/when'],
    ['a when: on a hook', { params, hooks: { before_turn: [{ handler: 'h', when: "params.tier == 'free'" }] } }, 'schema', '/hooks/before_turn/0/when'],
  ];
  for (const [name, extra, code, ptr] of invalid) {
    it(`rejects ${name}`, async () => {
      const result = await validateAgent(agent(extra));
      assert.ok(at(result, code).includes(ptr), `expected ${code} at "${ptr}", got ${JSON.stringify(result.diagnostics)}`);
    });
  }

  it('checks a templated with: when the session renders it, not before', async () => {
    const handlers = { budget: { kinds: ['guard' as const], schema: { type: 'object', properties: { max: { type: 'number' } } } } };
    const templated = await validateAgent(agent({ params, guards: { before_turn: [{ handler: 'budget', with: { max: '{{params.budget}}' } }] } }), { handlers });
    assert.deepEqual(templated.diagnostics, []);
    const literal = await validateAgent(agent({ guards: { before_turn: [{ handler: 'budget', with: { max: 'five' } }] } }), { handlers });
    assert.deepEqual(at(literal, 'handler-with'), ['/guards/before_turn/0/with/max']);
  });

  it('locks every part, whatever its when: says', async () => {
    const dir = tempDir({ 'skills/house/SKILL.md': 'house rules' });
    const doc = agent({ params, skills: ['skills://skillhub/code-review@1.4', { ref: 'file:./skills/house', when: "params.tier == 'gold'" }] });
    const { lock, diagnostics } = await createLock(doc, { baseDir: dir, registry: memoryRegistry() });
    assert.deepEqual(diagnostics, []);
    assert.deepEqual(Object.keys(lock.references), ['skills://skillhub/code-review@1.4', 'file:./skills/house']);
  });
});
