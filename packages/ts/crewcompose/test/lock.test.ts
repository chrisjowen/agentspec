import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { integrityOf, sha256Hex } from '../src/content.ts';
import { createLock, parseLock, serializeLock } from '../src/lock.ts';
import { MemoryRegistry } from '../src/resolver.ts';
import { validateAgent } from '../src/validate.ts';
import { agent, memoryRegistry, tempDir } from './helpers.ts';

const HASH_RE = /^sha256-[0-9a-f]{64}$/;

function fullAgent(): Record<string, unknown> {
  return agent({
    extensions: ['persona@1', 'ext://crewcompose/mood@2'],
    prompt: undefined,
    prompt_ref: 'file:./prompt.md',
    skills: ['skills://skillhub/code-review@1.4', 'file:./skills/house'],
  });
}

function files(): string {
  return tempDir({ 'prompt.md': 'Review carefully.', 'skills/house/SKILL.md': 'house rules', 'skills/house/notes/a.md': 'a' });
}

describe('lock', () => {
  it('records every reference with exact version, url and integrity', async () => {
    const dir = files();
    const { lock, diagnostics } = await createLock(fullAgent(), { baseDir: dir, registry: memoryRegistry() });
    assert.deepEqual(diagnostics, []);
    assert.deepEqual(Object.keys(lock.references), [
      'persona@1',
      'ext://crewcompose/mood@2',
      'file:./prompt.md',
      'skills://skillhub/code-review@1.4',
      'file:./skills/house',
    ]);
    assert.deepEqual(lock.references['skills://skillhub/code-review@1.4'], {
      kind: 'skills',
      version: '1.4.2',
      url: 'skills://skillhub/code-review@1.4.2',
      integrity: lock.references['skills://skillhub/code-review@1.4']!.integrity,
    });
    assert.equal(lock.references['persona@1']!.url, 'ext://crewcompose/persona@1.0.0');
    assert.equal(lock.references['file:./prompt.md']!.integrity, `sha256-${sha256Hex('Review carefully.')}`);
    for (const entry of Object.values(lock.references)) assert.match(entry.integrity, HASH_RE);
  });

  it('serialises byte-for-byte the same every time', async () => {
    const dir = files();
    const first = serializeLock((await createLock(fullAgent(), { baseDir: dir, registry: memoryRegistry() })).lock);
    const second = serializeLock((await createLock(fullAgent(), { baseDir: dir, registry: memoryRegistry() })).lock);
    assert.equal(first, second);
    assert.ok(first.endsWith('}\n'));
    assert.deepEqual(parseLock(first), JSON.parse(first));
  });

  it('does not depend on the order references are written in', async () => {
    const dir = files();
    const doc = fullAgent();
    const reordered = { ...doc, skills: [...(doc.skills as string[])].reverse(), extensions: [...(doc.extensions as string[])].reverse() };
    const a = serializeLock((await createLock(doc, { baseDir: dir, registry: memoryRegistry() })).lock);
    const b = serializeLock((await createLock(reordered, { baseDir: dir, registry: memoryRegistry() })).lock);
    assert.equal(a, b);
  });

  it('does not depend on where the config directory is', async () => {
    const a = serializeLock((await createLock(fullAgent(), { baseDir: files(), registry: memoryRegistry() })).lock);
    const b = serializeLock((await createLock(fullAgent(), { baseDir: files(), registry: memoryRegistry() })).lock);
    assert.equal(a, b);
  });

  it('keeps locked versions when the registry gains a newer one', async () => {
    const dir = files();
    const { lock: previous } = await createLock(fullAgent(), { baseDir: dir, registry: memoryRegistry() });
    const newer = memoryRegistry({
      'skills://skillhub/code-review': { '1.3.0': { 'SKILL.md': 'v1.3' }, '1.4.2': { 'SKILL.md': 'v1.4.2' }, '1.4.9': { 'SKILL.md': 'v1.4.9' } },
    });
    const kept = await createLock(fullAgent(), { baseDir: dir, registry: newer, previous });
    assert.equal(serializeLock(kept.lock), serializeLock(previous));
    const updated = await createLock(fullAgent(), { baseDir: dir, registry: newer, previous, update: true });
    assert.equal(updated.lock.references['skills://skillhub/code-review@1.4']!.version, '1.4.9');
  });

  it('fails when locked content changed under the same version', async () => {
    const dir = files();
    const { lock: previous } = await createLock(fullAgent(), { baseDir: dir, registry: memoryRegistry() });
    const tampered = memoryRegistry({ 'skills://skillhub/code-review': { '1.4.2': { 'SKILL.md': 'tampered' } } });
    const { diagnostics } = await createLock(fullAgent(), { baseDir: dir, registry: tampered, previous });
    assert.deepEqual(diagnostics.map((d) => [d.code, d.pointer]), [['integrity-mismatch', '/skills/0']]);
  });

  it('re-hashes local files on re-lock but holds validation to the lock', async () => {
    const dir = files();
    const doc = agent({ extensions: ['file:./ext.yaml'] });
    writeFileSync(join(dir, 'ext.yaml'), 'spec: extension/v1\nid: local\nversion: 1.0.0\n');
    const { lock } = await createLock(doc, { baseDir: dir });
    writeFileSync(join(dir, 'ext.yaml'), 'spec: extension/v1\nid: local\nversion: 1.0.1\n');
    const relocked = await createLock(doc, { baseDir: dir, previous: lock });
    assert.deepEqual(relocked.diagnostics, []);
    assert.notEqual(relocked.lock.references['file:./ext.yaml']!.integrity, lock.references['file:./ext.yaml']!.integrity);
    const validation = await validateAgent(doc, { baseDir: dir, lock });
    assert.deepEqual(validation.diagnostics.map((d) => d.code), ['integrity-mismatch']);
  });

  it('holds file: prompts and skills to the lock during validation', async () => {
    const dir = files();
    const { lock } = await createLock(fullAgent(), { baseDir: dir, registry: memoryRegistry() });
    assert.deepEqual((await validateAgent(fullAgent(), { baseDir: dir, registry: memoryRegistry(), lock })).diagnostics, []);
    writeFileSync(join(dir, 'skills/house/notes/a.md'), 'edited');
    const result = await validateAgent(fullAgent(), { baseDir: dir, registry: memoryRegistry(), lock });
    assert.deepEqual(result.diagnostics.map((d) => [d.code, d.pointer]), [['integrity-mismatch', '/skills/1']]);
  });

  it('checks a #sha256 pin in the reference', async () => {
    const registry = new MemoryRegistry({ 'prompts://acme/p': { '1.0.0': 'Say hello.' } });
    const good = `prompts://acme/p@1#sha256-${sha256Hex('Say hello.')}`;
    assert.deepEqual((await createLock(agent({ prompt: undefined, prompt_ref: good }), { registry })).diagnostics, []);
    const bad = `prompts://acme/p@1#sha256-${'0'.repeat(64)}`;
    const { diagnostics } = await createLock(agent({ prompt: undefined, prompt_ref: bad }), { registry });
    assert.deepEqual(diagnostics.map((d) => d.code), ['integrity-mismatch']);
  });

  it('reports references it cannot resolve', async () => {
    const { diagnostics } = await createLock(agent({ skills: ['skills://skillhub/missing@1'] }), { registry: memoryRegistry() });
    assert.deepEqual(diagnostics.map((d) => [d.code, d.pointer]), [['reference-unresolved', '/skills/0']]);
  });

  it('hashes a tree the way sha256sum lists it', () => {
    const dir = tempDir({ 'b.md': 'bee', 'a/z.md': 'zed', 'a.md': 'ay' });
    const listing = execFileSync('sh', ['-c', 'find . -type f | sed "s|^\\./||" | LC_ALL=C sort | while read -r f; do shasum -a 256 "$f" 2>/dev/null || sha256sum "$f"; done'], { cwd: dir, encoding: 'utf8' });
    const files = new Map([
      ['b.md', new TextEncoder().encode('bee')],
      ['a/z.md', new TextEncoder().encode('zed')],
      ['a.md', new TextEncoder().encode('ay')],
    ]);
    assert.equal(integrityOf({ type: 'tree', files }), `sha256-${sha256Hex(listing)}`);
  });

  it('treats reference strings that look like object keys as plain data', async () => {
    const registry = new MemoryRegistry({ 'ext://crewcompose/constructor': { '1.0.0': 'spec: extension/v1\nid: constructor\nversion: 1.0.0\n' } }, { defaultRegistry: 'crewcompose' });
    const doc = agent({ extensions: ['constructor'] });
    const { lock, diagnostics } = await createLock(doc, { registry });
    assert.deepEqual(diagnostics, []);
    assert.deepEqual(Object.keys(lock.references), ['constructor']);
    assert.deepEqual((await validateAgent(doc, { registry, lock })).diagnostics, []);
    assert.deepEqual((await validateAgent(doc, { registry, lock: { ...lock, references: {} } })).diagnostics, []);
  });

  it('rejects a malformed lock file', () => {
    assert.throws(() => parseLock('{"lockVersion": 2, "spec": "agent/v1", "references": {}}'));
    assert.throws(() => parseLock('{"lockVersion": 1, "spec": "agent/v1", "references": {"x": {"kind": "file", "url": "u", "integrity": "md5-x"}}}'));
  });
});
