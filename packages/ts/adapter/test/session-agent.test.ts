import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { agentForSession, HandlerRegistry, loadAgentDocument, ParamsError } from '../src/index.ts';

const handlers = new HandlerRegistry().guard('budget', () => 'allow', { schema: { type: 'object', properties: { max: { type: 'number' } }, required: ['max'] } });

async function load(extra: Record<string, unknown>) {
  return loadAgentDocument({ spec: 'agent/v1', name: 'a', prompt: 'Hi.', ...extra }, { handlers: handlers.catalog() });
}

describe('agentForSession', () => {
  it('leaves the definition whole and gives the session only what its params allow', async () => {
    const definition = await load({
      params: { tier: { type: 'string' } },
      tools: {
        echo: { type: 'function', description: 'Echo for {{params.tier}}.' },
        add: { type: 'function', description: 'Add.', when: "params.tier == 'gold'" },
      },
      mcp: { s: { url: 'https://x.example', headers: { 'X-Tier': '{{params.tier}}' }, when: { path: 'params.tier', in: ['gold', 'free'] } } },
    });
    const free = agentForSession(definition, { tier: 'free' });
    assert.deepEqual(free.tools.map((t) => [t.name, t.description]), [['echo', 'Echo for free.']]);
    assert.deepEqual(free.mcp.map((m) => (m.transport === 'http' ? m.headers : {})), [{ 'X-Tier': 'free' }]);
    assert.deepEqual(definition.tools.map((t) => t.name), ['echo', 'add']);
    assert.equal(definition.tools[0]!.description, 'Echo for {{params.tier}}.');
  });

  it('keeps a typed value typed and checks the rendered with: against the handler schema', async () => {
    const definition = await load({
      params: { max: { type: ['number', 'string'] } },
      guards: { before_turn: [{ handler: 'budget', with: { max: '{{params.max}}' } }] },
    });
    assert.deepEqual(agentForSession(definition, { max: 5 }, handlers.catalog()).guards.before_turn![0]!.with, { max: 5 });
    assert.throws(() => agentForSession(definition, { max: 'five' }, handlers.catalog()), (error: Error) => error instanceof ParamsError && /must be number/.test(error.message));
  });

  it('refuses a param that would smuggle a secret placeholder into an MCP header', async () => {
    const definition = await load({
      params: { tier: { type: 'string' } },
      mcp: { s: { url: 'https://x.example', headers: { 'X-Tier': '{{params.tier}}' } } },
    });
    assert.throws(() => agentForSession(definition, { tier: '${secret:OTHER_TOKEN}' }), (error: Error) => error instanceof ParamsError && /secret/.test(error.message));
  });

  it('only removes a guard marked optional', async () => {
    const definition = await load({
      params: { tier: { type: 'string' } },
      guards: { before_turn: [{ handler: 'budget', with: { max: 1 }, when: "params.tier == 'gold'", optional: true }] },
    });
    assert.equal(agentForSession(definition, { tier: 'free' }).guards.before_turn!.length, 0);
    assert.equal(agentForSession(definition, { tier: 'gold' }).guards.before_turn!.length, 1);
    // A hand-built definition with a non-optional guard under when: keeps the guard.
    const strict = { ...definition, guards: { before_turn: [{ ...definition.guards.before_turn![0]!, optional: false }] } };
    assert.equal(agentForSession(strict, { tier: 'free' }).guards.before_turn!.length, 1);
  });
});
