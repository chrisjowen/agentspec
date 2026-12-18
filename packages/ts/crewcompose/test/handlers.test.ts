import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseHandlerCatalog, type HandlerCatalog } from '../src/handlers.ts';
import { validateAgent } from '../src/validate.ts';
import { agent, at, codes } from './helpers.ts';

const handlers: HandlerCatalog = {
  'audit-log': { kinds: ['hook'] },
  'cost-budget': {
    kinds: ['guard'],
    schema: { type: 'object', required: ['max_usd'], properties: { max_usd: { type: 'number' } }, additionalProperties: false },
  },
  'redact-pii': {},
};

describe('handlers', () => {
  it('accepts registered handlers', async () => {
    const doc = agent({
      hooks: { after_tool_call: [{ handler: 'audit-log' }, { handler: 'redact-pii' }] },
      guards: { before_tool_call: [{ handler: 'cost-budget', with: { max_usd: 5 } }, { handler: 'redact-pii' }] },
    });
    const result = await validateAgent(doc, { handlers });
    assert.deepEqual(result.diagnostics, []);
    assert.equal(result.handlersChecked, true);
  });

  it('rejects an unknown handler', async () => {
    const result = await validateAgent(agent({ guards: { before_tool_call: [{ handler: 'cost-budgt', with: { max_usd: 1 } }] } }), { handlers });
    assert.deepEqual(at(result, 'unknown-handler'), ['/guards/before_tool_call/0/handler']);
    assert.match(result.diagnostics[0]!.message, /did you mean "cost-budget"/);
  });

  it('rejects an unknown hook handler too', async () => {
    const result = await validateAgent(agent({ hooks: { on_session_end: [{ handler: 'nope' }] } }), { handlers });
    assert.deepEqual(codes(result), ['unknown-handler']);
  });

  it('does not treat inherited object keys as handlers', async () => {
    const result = await validateAgent(agent({ hooks: { on_session_end: [{ handler: 'constructor' }] } }), { handlers });
    assert.deepEqual(codes(result), ['unknown-handler']);
  });

  it('rejects a guard-only handler used as a hook', async () => {
    const result = await validateAgent(agent({ hooks: { before_turn: [{ handler: 'cost-budget', with: { max_usd: 1 } }] } }), { handlers });
    assert.deepEqual(codes(result), ['handler-kind']);
  });

  it('validates with: against the handler schema', async () => {
    const result = await validateAgent(agent({ guards: { before_turn: [{ handler: 'cost-budget', with: { max_usd: 'five' } }] } }), { handlers });
    assert.deepEqual(at(result, 'handler-with'), ['/guards/before_turn/0/with/max_usd']);
    const missing = await validateAgent(agent({ guards: { before_turn: [{ handler: 'cost-budget' }] } }), { handlers });
    assert.deepEqual(at(missing, 'handler-with'), ['/guards/before_turn/0/with']);
  });

  it('says when handler names went unchecked', async () => {
    const result = await validateAgent(agent({ hooks: { before_turn: [{ handler: 'anything' }] } }));
    assert.deepEqual(result.diagnostics, []);
    assert.equal(result.handlersChecked, false);
  });

  it('parses a handlers/v1 catalogue and rejects a malformed one', () => {
    const good = parseHandlerCatalog({ spec: 'handlers/v1', handlers: { 'a-b': { kinds: ['hook'] } } });
    assert.deepEqual(good.catalog, { 'a-b': { kinds: ['hook'] } });
    const bad = parseHandlerCatalog({ spec: 'handlers/v1', handlers: { a: { kinds: ['filter'] } } });
    assert.equal(bad.catalog, undefined);
    assert.ok(bad.issues.length > 0);
  });
});
