import assert from 'node:assert/strict';
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { referenceAdapter } from '../src/conformance/reference.ts';
import { ScriptedModel } from '../src/conformance/scripted.ts';
import { HandlerRegistry } from '../src/handlers.ts';
import { documentGlob } from '../src/load-sources.ts';
import { lexicalIndexer, passages, rank, words } from '../src/memory/lexical.ts';
import { FileMemoryProvider, fileName, InMemoryMemoryProvider } from '../src/memory/providers.ts';
import { SessionSources } from '../src/memory/sources.ts';
import type { KnowledgeProvider, MemoryItem, MemoryProvider, MemoryRequest } from '../src/memory/types.ts';
import { Policy } from '../src/policy.ts';
import { createAgent } from '../src/runtime.ts';
import type { KnowledgeSpec, MemorySpec, ResolvedAgent } from '../src/types.ts';
import { tempDir } from './helpers.ts';

const request = (id = 'u1'): MemoryRequest => ({ memory: 'customer', agent: 'desk', scope: { scope: 'user', id }, config: {} });

describe('lexical search', () => {
  it('matches lower-cased ASCII words and ranks by shared words, ties in order', () => {
    assert.deepEqual(words('Refunds take 5 DAYS, maybe.'), ['refunds', 'take', '5', 'days', 'maybe']);
    const ranked = rank('refunds days', ['refunds', 'days and refunds', 'nothing', 'refunds again'], (t) => t, 5);
    assert.deepEqual(ranked.map((r) => r.item), ['days and refunds', 'refunds', 'refunds again']);
    assert.deepEqual(rank('', ['a', 'b'], (t) => t, 1).map((r) => r.item), ['a']);
  });

  it('splits documents into paragraph passages', async () => {
    assert.deepEqual(passages({ path: 'a.md', text: '# Title\n\nFirst para\nstill first.\n\n  \nSecond.' }).map((p) => p.id), ['a.md#1', 'a.md#2', 'a.md#3']);
    const index = await lexicalIndexer({ name: 'kb', ref: 'file:./kb', integrity: 'sha256-x', documents: [{ path: 'a.md', text: 'Cats purr.\n\nDogs bark.' }] });
    assert.deepEqual((await index.search('do dogs bark', 5)).map((h) => h.text), ['Dogs bark.']);
  });

  it('reads documents globs: ** spans directories, * does not', () => {
    assert.ok(documentGlob('policies/**/*.md').test('policies/a.md'));
    assert.ok(documentGlob('policies/**/*.md').test('policies/x/y/a.md'));
    assert.ok(!documentGlob('*.md').test('x/a.md'));
    assert.ok(documentGlob('doc?.txt').test('doc1.txt'));
  });
});

for (const [name, make] of [
  ['InMemoryMemoryProvider', () => new InMemoryMemoryProvider()],
  ['FileMemoryProvider', () => new FileMemoryProvider(tempDir({}))],
] as const) {
  describe(name, () => {
    it('remembers, recalls, lists and forgets within one scope', async () => {
      const provider = make();
      await provider.remember({ ...request(), text: 'Prefers metric units.' });
      await provider.remember({ ...request(), text: 'Lives in Perth.' });
      await provider.remember({ ...request('u2'), text: 'Prefers imperial units.' });
      assert.deepEqual((await provider.recall({ ...request(), query: 'which units', limit: 5 })).map((i) => i.text), ['Prefers metric units.']);
      assert.deepEqual((await provider.list(request())).map((i) => i.text), ['Prefers metric units.', 'Lives in Perth.']);
      const [first] = await provider.list(request());
      assert.equal(await provider.forget({ ...request(), ids: [first!.id] }), 1);
      assert.deepEqual((await provider.list(request())).map((i) => i.text), ['Lives in Perth.']);
      assert.equal(await provider.forget(request()), 1);
      assert.deepEqual(await provider.list(request()), []);
      assert.equal((await provider.list(request('u2'))).length, 1);
    });

    it('does not recall items past the retention', async () => {
      const provider = make();
      await provider.remember({ ...request(), text: 'Plan is Basic.' });
      const later = { ...request(), retentionMs: -1 };
      assert.deepEqual(await provider.recall({ ...later, query: 'plan', limit: 5 }), []);
    });
  });
}

describe('SessionSources retention', () => {
  it("checks a memory's retention against the injected clock, not the wall clock", async () => {
    const fakeNow = () => new Date('2020-06-01T00:00:00.000Z');
    const dir = tempDir({
      'config.yaml': ['spec: agent/v1', 'name: desk', 'prompt: Help.', 'memory:', '  customer: { provider: mem, scope: user, retention: 180d }'].join('\n'),
    });
    const memory = new InMemoryMemoryProvider({ now: fakeNow });
    memory.seed('customer', { text: 'Prefers metric units.', scope: { scope: 'user', id: 'u1' } });
    const model = new ScriptedModel();
    model.push([{ tool_calls: [{ name: 'recall_customer', args: { query: 'units' } }] }, { text: 'done' }]);
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(model), handlers: new HandlerRegistry().memory('mem', memory), now: fakeNow });
    const session = await agent.startSession({ identity: { user: 'u1' } });
    await session.turn('Which units?');
    assert.ok(model.seen.some((s) => s.includes('Prefers metric units.')), `expected the recalled fact in what the model saw:\n${model.seen.join('\n---\n')}`);
  });

  it('clamps a negative limit to zero rather than slicing from the end', async () => {
    // A provider that ignores `limit` itself (unlike the reference providers' own ranking),
    // so only SessionSources' own clamp decides what a negative limit returns.
    const items: MemoryItem[] = ['a', 'b', 'c'].map((text, i) => ({ id: `m${i}`, text, createdAt: new Date().toISOString(), scope: { scope: 'user', id: 'u1' } }));
    const provider: MemoryProvider = {
      recall: async () => items,
      remember: async (request) => ({ id: 'x', text: request.text, createdAt: new Date().toISOString(), scope: request.scope }),
      list: async () => items,
      forget: async () => 0,
    };
    const handlers = new HandlerRegistry().memory('mem', provider);
    const memorySpec: MemorySpec = { name: 'customer', provider: 'mem', scope: 'user', read: 'tool', write: 'none', topK: 5, with: {} };
    const agentDef: ResolvedAgent = { name: 'desk', prompt: 'Help.', params: {}, tools: [], mcp: [], skills: [], hooks: {}, guards: {}, extensions: [], memory: [memorySpec], knowledge: [], events: [], io: { input: { text: true }, output: { text: true } }, secretsDeclared: false, secrets: {}, environment: {} };
    const policy = new Policy({ hooks: {}, guards: {} }, { id: 's1', agent: 'desk', params: {} }, { handlers });
    const sources = new SessionSources({ agent: agentDef, handlers, indexes: new Map(), identity: { user: 'u1' }, sessionId: 's1', policy, secrets: () => undefined });
    const result = await sources.recall(memorySpec, 'units', -1);
    assert.equal(result.ok, true);
    assert.deepEqual(result.value, []);
  });

  it("fills \${env:NAME} in a memory and knowledge source's with:, the same as \${secret:NAME}", async () => {
    const seen: { memory?: Record<string, unknown>; knowledge?: Record<string, unknown> } = {};
    const memoryProvider: MemoryProvider = {
      recall: async (request) => {
        seen.memory = request.config;
        return [];
      },
      remember: async (request) => ({ id: 'x', text: request.text, createdAt: new Date().toISOString(), scope: request.scope }),
      list: async () => [],
      forget: async () => 0,
    };
    const knowledgeProvider: KnowledgeProvider = {
      search: async (request) => {
        seen.knowledge = request.config;
        return [];
      },
    };
    const handlers = new HandlerRegistry().memory('mem', memoryProvider).knowledge('kb', knowledgeProvider);
    const memorySpec: MemorySpec = { name: 'customer', provider: 'mem', scope: 'user', read: 'tool', write: 'none', topK: 5, with: { space: '${env:MEM_SPACE}' } };
    const knowledgeSpec: KnowledgeSpec = { name: 'kb', kind: 'live', provider: 'kb', search: 'tool', topK: 5, with: { space: '${env:KB_SPACE}' } };
    const agentDef: ResolvedAgent = {
      name: 'desk',
      prompt: 'Help.',
      params: {},
      tools: [],
      mcp: [],
      skills: [],
      hooks: {},
      guards: {},
      extensions: [],
      memory: [memorySpec],
      knowledge: [knowledgeSpec],
      events: [],
      io: { input: { text: true }, output: { text: true } },
      secretsDeclared: false,
      secrets: {},
      environment: {},
    };
    const policy = new Policy({ hooks: {}, guards: {} }, { id: 's1', agent: 'desk', params: {} }, { handlers });
    const environment = (name: string) => ({ MEM_SPACE: 'prod-mem', KB_SPACE: 'prod-kb' })[name];
    const sources = new SessionSources({ agent: agentDef, handlers, indexes: new Map(), identity: { user: 'u1' }, sessionId: 's1', policy, secrets: () => undefined, environment });
    await sources.recall(memorySpec, 'units', 5);
    await sources.search(knowledgeSpec, 'units', 5);
    assert.deepEqual(seen.memory, { space: 'prod-mem' });
    assert.deepEqual(seen.knowledge, { space: 'prod-kb' });
  });
});

describe('memories and forget', () => {
  it('shows a user what the agent remembers about them, and forgets it on request', async () => {
    const dir = tempDir({
      'config.yaml': [
        'spec: agent/v1',
        'name: desk',
        'prompt: Help.',
        'memory:',
        '  customer: { provider: mem, scope: user, write: tool }',
        '  notes: { provider: mem, scope: agent, write: tool }',
      ].join('\n'),
    });
    const memory = new InMemoryMemoryProvider();
    memory.seed('customer', { text: 'Prefers metric units.', scope: { scope: 'user', id: 'u1' } });
    memory.seed('customer', { text: 'Prefers imperial units.', scope: { scope: 'user', id: 'u2' } });
    memory.seed('notes', { text: 'Team note.', scope: { scope: 'agent', id: 'desk' } });
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(new ScriptedModel()), handlers: new HandlerRegistry().memory('mem', memory) });
    const mine = await agent.memories({ user: 'u1' });
    assert.deepEqual(Object.keys(mine), ['customer']);
    assert.deepEqual(mine.customer!.map((i) => i.text), ['Prefers metric units.']);
    assert.deepEqual(await agent.forget({ user: 'u1' }), { customer: 1 });
    assert.deepEqual(memory.all().map((i) => i.text), ['Prefers imperial units.', 'Team note.']);
  });

  it('runs after_recall for memories(), withholding a denied memory\'s items', async () => {
    const dir = tempDir({
      'config.yaml': [
        'spec: agent/v1',
        'name: desk',
        'prompt: Help.',
        'memory:',
        '  customer: { provider: mem, scope: user, write: tool }',
        '  notes: { provider: mem, scope: user, write: tool }',
        'guards:',
        '  after_recall:',
        '    - handler: deny-notes',
        '      match: { memory: notes }',
      ].join('\n'),
    });
    const memory = new InMemoryMemoryProvider();
    memory.seed('customer', { text: 'Prefers metric units.', scope: { scope: 'user', id: 'u1' } });
    memory.seed('notes', { text: 'Secret note.', scope: { scope: 'user', id: 'u1' } });
    const handlers = new HandlerRegistry().memory('mem', memory).guard('deny-notes', () => 'deny');
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(new ScriptedModel()), handlers });
    const mine = await agent.memories({ user: 'u1' });
    assert.deepEqual(mine.customer!.map((i) => i.text), ['Prefers metric units.']);
    assert.deepEqual(mine.notes, []);
  });

  it('fires on_memory_forget as a hook that cannot block the deletion', async () => {
    const dir = tempDir({
      'config.yaml': [
        'spec: agent/v1',
        'name: desk',
        'prompt: Help.',
        'memory:',
        '  customer: { provider: mem, scope: user, write: tool }',
        'hooks:',
        '  on_memory_forget:',
        '    - handler: record',
      ].join('\n'),
    });
    const memory = new InMemoryMemoryProvider();
    memory.seed('customer', { text: 'Prefers metric units.', scope: { scope: 'user', id: 'u1' } });
    const events: unknown[] = [];
    const handlers = new HandlerRegistry().memory('mem', memory).hook('record', (event) => {
      events.push(event.data);
    });
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(new ScriptedModel()), handlers });
    assert.deepEqual(await agent.forget({ user: 'u1' }), { customer: 1 });
    assert.deepEqual(events, [{ scope: 'user', ids: 'all', count: 1 }]);
  });

  it('refuses write: auto on a provider that cannot extract, and an unregistered provider', async () => {
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: desk\nprompt: Help.\nmemory:\n  notes: { provider: mem, scope: agent, write: auto }\n' });
    const handlers = new HandlerRegistry().memory('mem', new InMemoryMemoryProvider());
    await assert.rejects(createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(new ScriptedModel()), handlers }), { name: 'BindingError', message: /cannot extract/ });
    await assert.rejects(createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(new ScriptedModel()) }), { name: 'AgentLoadError', message: /unknown-provider/ });
  });

  it('refuses memories() when a buggy provider leaks another scope\'s item into list()', async () => {
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: desk\nprompt: Help.\nmemory:\n  customer: { provider: mem, scope: user, write: tool }\n' });
    const leaking: MemoryProvider = {
      recall: async () => [],
      remember: async (request) => ({ id: 'x', text: request.text, createdAt: new Date().toISOString(), scope: request.scope }),
      list: async () => [{ id: 'm1', text: "u2's secret.", createdAt: new Date().toISOString(), scope: { scope: 'user', id: 'u2' } }],
      forget: async () => 0,
    };
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(new ScriptedModel()), handlers: new HandlerRegistry().memory('mem', leaking) });
    await assert.rejects(agent.memories({ user: 'u1' }), { name: 'MemoryScopeError' });
  });
});

describe('FileMemoryProvider files', () => {
  it('keeps scope ids that differ only in case in different files', async () => {
    const dir = tempDir({});
    const provider = new FileMemoryProvider(dir);
    await provider.remember({ ...request('UserA'), text: "UserA's fact." });
    await provider.remember({ ...request('usera'), text: "usera's fact." });
    assert.notEqual(fileName('UserA').toLowerCase(), fileName('usera').toLowerCase());
    assert.deepEqual(readdirSync(join(dir, 'customer', 'user')).sort(), [`${fileName('UserA')}.jsonl`, 'usera.jsonl'].sort());
    assert.deepEqual((await provider.list(request('UserA'))).map((i) => i.text), ["UserA's fact."]);
    assert.equal(await provider.forget(request('usera')), 1);
    assert.deepEqual((await provider.list(request('UserA'))).map((i) => i.text), ["UserA's fact."]);
  });

  it("never returns or forgets a line stored under another scope, even in the requested scope's file", async () => {
    const dir = tempDir({});
    const provider = new FileMemoryProvider(dir);
    await provider.remember({ ...request('u1'), text: "u1's fact." });
    const file = join(dir, 'customer', 'user', 'u1.jsonl');
    const foreign = { id: 'x', text: "u2's fact.", createdAt: new Date().toISOString(), scope: { scope: 'user', id: 'u2' } };
    const legacy = { id: 'y', text: 'Unowned fact.', createdAt: new Date().toISOString() };
    appendFileSync(file, `${JSON.stringify(foreign)}\n${JSON.stringify(legacy)}\n`);
    assert.deepEqual((await provider.list(request('u1'))).map((i) => i.text), ["u1's fact."]);
    assert.deepEqual((await provider.recall({ ...request('u1'), query: 'fact', limit: 5 })).map((i) => i.text), ["u1's fact."]);
    assert.equal(await provider.forget(request('u1')), 1);
    assert.deepEqual(readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line).id), ['x', 'y']);
  });

  it('never brings back facts a concurrent forget deleted', async () => {
    const dir = tempDir({});
    const past = new FileMemoryProvider(dir, { now: () => new Date('2000-01-01T00:00:00.000Z') });
    const provider = new FileMemoryProvider(dir);
    for (let round = 0; round < 25; round++) {
      const scope = request(`u${round}`);
      await past.remember({ ...scope, text: 'Expired fact.' });
      await provider.remember({ ...scope, text: 'Forgotten fact.' });
      // remember drops the expired fact (a rewrite) while forget deletes everything.
      await Promise.all([provider.remember({ ...scope, retentionMs: 86_400_000, text: 'New fact.' }), provider.forget(scope)]);
      const left = (await provider.list(scope)).map((i) => i.text);
      assert.ok(!left.includes('Forgotten fact.'), `round ${round}: a forgotten fact came back: ${left.join(', ')}`);
    }
  });
});

describe('memories() retention', () => {
  it("never shows an item past the memory's retention, by the agent's clock, nor hands it to after_recall", async () => {
    const now = () => new Date('2020-06-01T00:00:00.000Z');
    const dir = tempDir({
      'config.yaml': ['spec: agent/v1', 'name: desk', 'prompt: Help.', 'memory:', '  customer: { provider: mem, scope: user, retention: 30d }', 'hooks:', '  after_recall:', '    - handler: record'].join('\n'),
    });
    const memory = new InMemoryMemoryProvider({ now });
    memory.seed('customer', { text: 'Fresh fact.', scope: { scope: 'user', id: 'u1' }, createdAt: '2020-05-20T00:00:00.000Z' });
    memory.seed('customer', { text: 'Expired fact.', scope: { scope: 'user', id: 'u1' }, createdAt: '2020-01-01T00:00:00.000Z' });
    const recalled: unknown[] = [];
    const handlers = new HandlerRegistry().memory('mem', memory).hook('record', (event) => {
      recalled.push(event.data.items);
    });
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(new ScriptedModel()), handlers, now });
    assert.deepEqual((await agent.memories({ user: 'u1' })).customer!.map((i) => i.text), ['Fresh fact.']);
    assert.deepEqual(recalled, [['Fresh fact.']]);
  });
});
