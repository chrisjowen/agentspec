import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { HandlerCatalog } from '../src/handlers.ts';
import { createLock, parseLock, serializeLock } from '../src/lock.ts';
import { generatedTools } from '../src/sources.ts';
import { validateAgent } from '../src/validate.ts';
import { agent, at, codes, memoryRegistry, tempDir } from './helpers.ts';

const catalog: HandlerCatalog = {
  mem0: { kinds: ['memory'], schema: { type: 'object', properties: { collection: { type: 'string' } }, additionalProperties: false } },
  docket: { kinds: ['memory', 'knowledge'] },
  'redact-pii': { kinds: ['guard'] },
};

describe('memory and knowledge', () => {
  it('accepts the blocks, their events and match keys', async () => {
    const doc = agent({
      memory: {
        customer: { provider: 'mem0', scope: 'user', read: 'auto', write: 'tool', retention: '180d', top_k: 3, with: { collection: 'desk' } },
        team_notes: { provider: 'docket', scope: 'tenant', read: 'tool', write: 'none' },
      },
      knowledge: {
        handbook: { provider: 'docket', search: 'auto', top_k: 5 },
      },
      session: { durable: true, retention: '30d' },
      guards: {
        before_memory_write: [{ handler: 'redact-pii', match: { memory: 'customer' } }],
        after_recall: [{ handler: 'redact-pii', match: { knowledge: 'hand*' } }],
      },
    });
    const result = await validateAgent(doc, { handlers: catalog });
    assert.deepEqual(result.diagnostics, []);
  });

  it('accepts a hook on on_memory_forget but rejects a guard there: deletions cannot be blocked', async () => {
    const doc = agent({
      memory: { customer: { provider: 'mem0', scope: 'user' } },
      hooks: { on_memory_forget: [{ handler: 'audit-log', match: { memory: 'customer' } }] },
      guards: { on_memory_forget: [{ handler: 'redact-pii' }] },
    });
    const result = await validateAgent(doc);
    assert.deepEqual(at(result, 'hook-only-event'), ['/guards/on_memory_forget']);
  });

  it('rejects an unknown scope, a bad retention and a memory without a provider', async () => {
    const result = await validateAgent(
      agent({ memory: { a: { provider: 'mem0', scope: 'world' }, b: { provider: 'mem0', scope: 'user', retention: '3 days' }, c: { scope: 'user' } } }),
    );
    assert.deepEqual(at(result, 'schema').sort(), ['/memory/a/scope', '/memory/b/retention', '/memory/c']);
  });

  it('rejects a knowledge source with both use and provider', async () => {
    const result = await validateAgent(agent({ knowledge: { kb: { use: 'knowledge://acme/policies@3', provider: 'docket' } } }));
    assert.deepEqual(at(result, 'schema'), ['/knowledge/kb/provider']);
  });

  it('accepts knowledge:// only in knowledge.use', async () => {
    const wrong = await validateAgent(agent({ knowledge: { kb: { use: 'skills://acme/policies' } } }));
    assert.deepEqual(codes(wrong), ['reference-kind']);
    const elsewhere = await validateAgent(agent({ skills: ['knowledge://acme/policies'] }));
    assert.deepEqual(codes(elsewhere), ['reference-kind']);
  });

  it('checks a knowledge file: part exists inside the agent directory', async () => {
    const dir = tempDir({ 'kb/knowledge.yaml': 'spec: knowledge/v1\ndocuments: ["*.md"]\n', 'kb/a.md': 'A' });
    assert.deepEqual((await validateAgent(agent({ knowledge: { kb: { use: 'file:./kb' } } }), { baseDir: dir })).diagnostics, []);
    const missing = await validateAgent(agent({ knowledge: { kb: { use: 'file:./nope' } } }), { baseDir: dir });
    assert.deepEqual(codes(missing), ['file-not-found']);
  });

  it('names the generated tools and rejects a collision with a declared tool', async () => {
    const doc = agent({
      memory: { customer: { provider: 'mem0', scope: 'user', write: 'tool' }, quiet: { provider: 'mem0', scope: 'user', read: 'auto' } },
      knowledge: { policies: { provider: 'docket' }, faq: { provider: 'docket', search: 'auto' } },
      tools: { recall_customer: { type: 'function', description: 'Mine.' } },
    });
    assert.deepEqual(
      generatedTools(doc).map((t) => t.name),
      ['recall_customer', 'remember_customer', 'search_policies'],
    );
    const result = await validateAgent(doc);
    assert.deepEqual(at(result, 'schema'), ['/tools/recall_customer']);
  });

  it('checks providers against the catalogue: name, kind and with', async () => {
    const result = await validateAgent(
      agent({
        memory: {
          a: { provider: 'mem1', scope: 'user' },
          b: { provider: 'redact-pii', scope: 'user' },
          c: { provider: 'mem0', scope: 'user', with: { collection: 7 } },
        },
        knowledge: { d: { provider: 'mem0' } },
      }),
      { handlers: catalog },
    );
    assert.deepEqual(at(result, 'unknown-provider'), ['/memory/a/provider']);
    assert.match(result.diagnostics.find((d) => d.code === 'unknown-provider')!.message, /did you mean "mem0"/);
    assert.deepEqual(at(result, 'provider-kind').sort(), ['/knowledge/d/provider', '/memory/b/provider']);
    assert.deepEqual(at(result, 'provider-with'), ['/memory/c/with/collection']);
  });

  it('keeps credentials in a provider with: as placeholders', async () => {
    const bad = await validateAgent(agent({ memory: { a: { provider: 'mem0', scope: 'user', with: { api_key: 'plain-text-key' } } } }));
    assert.deepEqual(at(bad, 'literal-secret'), ['/memory/a/with/api_key']);
    const good = await validateAgent(agent({ knowledge: { a: { provider: 'docket', with: { api_key: '${secret:DOCKET_KEY}' } } } }));
    assert.deepEqual(good.diagnostics, []);
  });

  it('rejects an unknown session key', async () => {
    const result = await validateAgent(agent({ session: { durable: true, store: 'postgres' } }));
    assert.deepEqual(at(result, 'schema'), ['/session/store']);
  });

  it('locks knowledge parts and records live stores as live', async () => {
    const dir = tempDir({ 'kb/knowledge.yaml': 'spec: knowledge/v1\ndocuments: ["*.md"]\n', 'kb/a.md': 'A' });
    const doc = agent({ knowledge: { kb: { use: 'file:./kb' }, handbook: { provider: 'docket' } } });
    const { lock, diagnostics } = await createLock(doc, { baseDir: dir, registry: memoryRegistry() });
    assert.deepEqual(diagnostics, []);
    assert.equal(lock.references['file:./kb']!.kind, 'file');
    assert.deepEqual(lock.live, { handbook: { kind: 'knowledge', provider: 'docket' } });
    assert.deepEqual(parseLock(serializeLock(lock)), lock);
    const plain = await createLock(agent(), { baseDir: dir });
    assert.equal('live' in plain.lock, false);
  });

  it('holds a changed knowledge part to its lock', async () => {
    const dir = tempDir({ 'kb/knowledge.yaml': 'spec: knowledge/v1\ndocuments: ["*.md"]\n', 'kb/a.md': 'A' });
    const doc = agent({ knowledge: { kb: { use: 'file:./kb' } } });
    const { lock } = await createLock(doc, { baseDir: dir });
    const changed = tempDir({ 'kb/knowledge.yaml': 'spec: knowledge/v1\ndocuments: ["*.md"]\n', 'kb/a.md': 'B' });
    const result = await validateAgent(doc, { baseDir: changed, lock });
    assert.deepEqual(codes(result), ['integrity-mismatch']);
  });

  it('resolves knowledge:// parts from a registry', async () => {
    const registry = memoryRegistry({ 'knowledge://acme/policies': { '3.0.1': { 'knowledge.yaml': 'spec: knowledge/v1\ndocuments: ["*.md"]\n', 'refunds.md': 'Refunds take 5 days.' } } });
    const { lock, diagnostics } = await createLock(agent({ knowledge: { policies: { use: 'knowledge://acme/policies@3' } } }), { registry });
    assert.deepEqual(diagnostics, []);
    assert.deepEqual(lock.references['knowledge://acme/policies@3']!.version, '3.0.1');
  });

  it('rejects a malformed live entry', () => {
    assert.throws(() => parseLock(JSON.stringify({ lockVersion: 1, spec: 'agent/v1', references: {}, live: { kb: { kind: 'memory' } } })), /live entry for kb/);
  });
});
