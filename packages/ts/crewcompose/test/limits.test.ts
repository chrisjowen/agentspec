import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { validateCrewV2 } from '../src/crew-v2.ts';
import { validateCrew } from '../src/crew.ts';
import { limitCaps, widenedLimits } from '../src/limits.ts';
import { DirectoryRegistry } from '../src/resolver.ts';
import { validateAgent } from '../src/validate.ts';
import { agent, at, codes, ROOT, tempDir } from './helpers.ts';

const registry = new DirectoryRegistry(join(ROOT, 'registry'), { defaultRegistry: 'crewcompose' });

const limits = { max_turns: 50, max_steps: 40, max_tool_calls: 200, tokens: { input: '2m', output: '200k' }, timeout: '30m', turn_timeout: '5m', budget_usd: 5, on_exceeded: 'end_turn' };

describe('limits and model policies (agent/v1)', () => {
  it('accepts every limit, fallback rules, a context policy and the new events', async () => {
    const result = await validateAgent(
      agent({
        limits,
        model: {
          prefer: ['claude-opus'],
          fallback: [
            { on: ['overloaded', 'rate_limited'], to: ['claude-sonnet'], after: 2 },
            { on: ['context_exceeded'], to: ['gemini-pro'], min_context: '1m' },
            { on: ['refused'], to: [] },
          ],
          context: { strategy: 'compact', at: '80%', keep: { first_turns: 1, last_turns: 6, tools: ['lookup'] }, summarizer: { prefer: ['claude-haiku'] }, max_compactions: 5 },
        },
        hooks: { on_limit: [{ handler: 'h' }], on_model_switch: [{ handler: 'h' }], before_compaction: [{ handler: 'h' }], after_compaction: [{ handler: 'h' }] },
      }),
    );
    assert.deepEqual(result.diagnostics, []);
  });

  for (const [name, extra, pointer] of [
    ['an unknown limit', { limits: { max_hours: 2 } }, '/limits/max_hours'],
    ['a malformed duration', { limits: { timeout: '30 minutes' } }, '/limits/timeout'],
    ['a zero budget', { limits: { budget_usd: 0 } }, '/limits/budget_usd'],
    ['empty token limits', { limits: { tokens: {} } }, '/limits/tokens'],
    ['an unknown on_exceeded', { limits: { on_exceeded: 'pause' } }, '/limits/on_exceeded'],
    ['an unknown error class', { model: { fallback: [{ on: ['flaky'], to: ['x'] }] } }, '/model/fallback/0/on/0'],
    ['a fallback rule without to', { model: { fallback: [{ on: ['overloaded'] }] } }, '/model/fallback/0'],
    ['an unknown strategy', { model: { context: { strategy: 'forget' } } }, '/model/context/strategy'],
    ['a percentage over 100', { model: { context: { strategy: 'fail', at: '120%' } } }, '/model/context/at'],
    ['a summarizer without compact', { model: { context: { strategy: 'truncate', summarizer: { prefer: ['x'] } } } }, '/model/context'],
  ] as const) {
    it(`rejects ${name}`, async () => {
      const result = await validateAgent(agent(extra as Record<string, unknown>));
      assert.ok(at(result, 'schema').includes(pointer), JSON.stringify(result.diagnostics));
    });
  }

  it('compares caps across units', () => {
    assert.deepEqual(Object.fromEntries(limitCaps(limits)), {
      max_turns: 50,
      max_steps: 40,
      max_tool_calls: 200,
      'tokens.input': 2_000_000,
      'tokens.output': 200_000,
      timeout: 1_800_000,
      turn_timeout: 300_000,
      budget_usd: 5,
    });
    assert.deepEqual(widenedLimits({ timeout: '30m', tokens: { input: '2m' } }, { timeout: '1h', tokens: { input: '1m' }, max_steps: 3 }).map((w) => w.cap), ['timeout']);
  });
});

describe('overrides.limits (crew/v1 and crew/v2)', () => {
  const dir = tempDir({
    'coder.yaml': 'spec: agent/v1\nname: coder\nprompt: Code.\nlimits: { budget_usd: 5, max_steps: 20 }\n',
    'free.yaml': 'spec: agent/v1\nname: free\nprompt: Anything.\n',
  });
  const crew = (overrides: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    spec: 'crew/v1',
    name: 'c',
    pattern: 'orchestrator@1',
    members: { lead: { agent: 'file:./free.yaml' }, coder: { agent: 'file:./coder.yaml', overrides: { limits: overrides } }, ...extra },
    orchestrator: { lead: 'lead' },
  });

  it('accepts overrides that tighten, or cap what the agent leaves open', async () => {
    const result = await validateCrew(crew({ budget_usd: 2, max_tool_calls: 10 }), { baseDir: dir, registry });
    assert.deepEqual(result.diagnostics, []);
  });

  it('rejects an override that would loosen the agent (limit-widened)', async () => {
    const result = await validateCrew(crew({ budget_usd: 10, max_steps: 20 }), { baseDir: dir, registry });
    assert.deepEqual(codes(result), ['limit-widened']);
    assert.deepEqual(at(result, 'limit-widened'), ['/members/coder/overrides/limits/budget_usd']);
  });

  it('rejects limits on a remote member (member-override)', async () => {
    const result = await validateCrew(crew({ budget_usd: 1 }, { far: { remote: { protocol: 'http', url: 'https://x.example' }, overrides: { limits: { max_turns: 1 } } } }), { baseDir: dir, registry });
    assert.deepEqual(at(result, 'member-override'), ['/members/far/overrides/limits']);
  });

  it('checks a crew/v2 template the same way', async () => {
    const doc = {
      spec: 'crew/v2',
      name: 'w',
      templates: { worker: { agent: 'file:./coder.yaml', overrides: { limits: { tokens: { input: '1m' }, max_steps: 40 } } } },
      workflows: { run: { stages: [{ id: 'work', do: 'template:worker', prompt: 'Work.' }] } },
    };
    const result = await validateCrewV2(doc, { baseDir: dir, registry });
    assert.deepEqual(at(result, 'limit-widened'), ['/templates/worker/overrides/limits/max_steps']);
  });
});
