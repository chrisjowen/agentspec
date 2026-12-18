import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MemoryRegistry } from '../src/resolver.ts';
import { validateAgent } from '../src/validate.ts';
import { agent, at, codes, memoryRegistry, personaManifest, tempDir } from './helpers.ts';

const registry = memoryRegistry();

describe('extension-owned keys', () => {
  it('rejects an extension block when no extension is declared', async () => {
    const result = await validateAgent(agent({ persona: { name: 'Aunty Chan' } }), { registry });
    assert.deepEqual(at(result, 'unknown-key'), ['/persona']);
  });

  it('accepts the block once its extension is declared', async () => {
    const result = await validateAgent(agent({ extensions: ['persona@1'], persona: { name: 'Aunty Chan', tone: 'warm' } }), { registry });
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(result.extensions, [{ ref: 'persona@1', id: 'persona', version: '1.0.0', blocks: ['persona'], events: [] }]);
  });

  it('validates the block against the extension schema', async () => {
    const result = await validateAgent(agent({ extensions: ['ext://crewcompose/persona@1'], persona: { tone: 'warm', emoji: true } }), { registry });
    assert.deepEqual(codes(result), ['extension-block', 'extension-block']);
    assert.deepEqual(at(result, 'extension-block').sort(), ['/persona', '/persona/emoji']);
  });

  it('allows a declared extension whose block is absent', async () => {
    const result = await validateAgent(agent({ extensions: ['persona@1'] }), { registry });
    assert.deepEqual(result.diagnostics, []);
  });

  it('keeps keys of one extension unknown to another', async () => {
    const result = await validateAgent(agent({ extensions: ['mood@2'], mood: 'calm', persona: { name: 'A' } }), { registry });
    assert.deepEqual(at(result, 'unknown-key'), ['/persona']);
  });

  it('adds extension events to hooks and guards', async () => {
    const doc = agent({ hooks: { on_mood_change: [{ handler: 'log' }] } });
    assert.deepEqual(at(await validateAgent(doc, { registry }), 'unknown-event'), ['/hooks/on_mood_change']);
    const declared = await validateAgent({ ...doc, extensions: ['mood@2'] }, { registry });
    assert.deepEqual(declared.diagnostics, []);
  });

  it('rejects an extension that claims a core key', async () => {
    const reg = new MemoryRegistry({
      'ext://acme/bad': { '1.0.0': 'spec: extension/v1\nid: bad\nversion: 1.0.0\nblocks:\n  tools:\n    schema: {}\n' },
    });
    const result = await validateAgent(agent({ extensions: ['ext://acme/bad@1'] }), { registry: reg });
    assert.deepEqual(codes(result), ['extension-conflict']);
  });

  it('rejects two extensions that claim the same key', async () => {
    const reg = memoryRegistry({
      'ext://acme/persona2': { '1.0.0': personaManifest.replace('id: persona', 'id: persona2') },
    });
    const result = await validateAgent(agent({ extensions: ['persona@1', 'ext://acme/persona2@1'] }), { registry: reg });
    assert.deepEqual(codes(result), ['extension-conflict']);
  });

  it('rejects the same extension declared twice', async () => {
    const result = await validateAgent(agent({ extensions: ['persona@1', 'ext://crewcompose/persona'] }), { registry });
    assert.deepEqual(codes(result), ['extension-conflict']);
  });

  it('rejects a manifest whose id does not match the reference', async () => {
    const reg = new MemoryRegistry({ 'ext://acme/emoji': { '1.0.0': personaManifest } });
    const result = await validateAgent(agent({ extensions: ['ext://acme/emoji@1'] }), { registry: reg });
    assert.deepEqual(codes(result), ['extension-invalid']);
  });

  it('rejects a manifest whose version does not match the registry', async () => {
    const reg = new MemoryRegistry({ 'ext://acme/persona': { '1.2.0': personaManifest } });
    const result = await validateAgent(agent({ extensions: ['ext://acme/persona@1'] }), { registry: reg });
    assert.deepEqual(codes(result), ['extension-invalid']);
  });

  it('rejects an invalid manifest', async () => {
    const reg = new MemoryRegistry({ 'ext://acme/x': { '1.0.0': 'spec: extension/v1\nid: x\nversion: 1.0.0\nblocks:\n  x: { description: no schema }\n' } });
    const result = await validateAgent(agent({ extensions: ['ext://acme/x'] }), { registry: reg });
    assert.deepEqual(codes(result), ['extension-invalid']);
  });

  it('fails, never skips, when an extension cannot be resolved', async () => {
    assert.deepEqual(codes(await validateAgent(agent({ extensions: ['persona@1'] }))), ['extension-unresolved']);
    const noDefault = new MemoryRegistry({});
    assert.deepEqual(codes(await validateAgent(agent({ extensions: ['persona@1'] }), { registry: noDefault })), ['extension-unresolved']);
    assert.deepEqual(codes(await validateAgent(agent({ extensions: ['ext://crewcompose/persona@9'] }), { registry })), ['extension-unresolved']);
  });

  it('loads a local extension by file: reference', async () => {
    const dir = tempDir({ 'ext/persona/extension.yaml': personaManifest, 'persona.yaml': personaManifest });
    for (const ref of ['file:./ext/persona', 'file:persona.yaml']) {
      const result = await validateAgent(agent({ extensions: [ref], persona: { name: 'A' } }), { baseDir: dir });
      assert.deepEqual(result.diagnostics, [], ref);
    }
  });
});
