import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseReference, selectVersion, satisfies } from '../src/reference.ts';
import { FileResolver, ResolveError } from '../src/resolver.ts';
import { validateAgent } from '../src/validate.ts';
import { agent, at, codes, tempDir } from './helpers.ts';

const HASH = 'a'.repeat(64);

describe('parseReference', () => {
  const valid: [string, Parameters<typeof parseReference>[1], unknown][] = [
    ['skills://skillhub/xyz', { kind: 'skills' }, { kind: 'skills', registry: 'skillhub', name: 'xyz', version: undefined, integrity: undefined }],
    ['skills://skillhub/code-review@1.4', { kind: 'skills' }, { registry: 'skillhub', name: 'code-review', version: '1.4' }],
    [`prompts://acme/reviewer@2.0.1#sha256-${HASH}`, { kind: 'prompts' }, { version: '2.0.1', integrity: `sha256-${HASH}` }],
    ['ext://acme.io/emoji@2', { kind: 'ext' }, { registry: 'acme.io', name: 'emoji', version: '2' }],
    ['persona@1', { kind: 'ext', allowBare: true }, { kind: 'ext', registry: undefined, name: 'persona', version: '1' }],
    ['toolsets://acme/git-readonly@1.0.0-rc.1', { kind: 'toolsets' }, { version: '1.0.0-rc.1' }],
    ['mcp://registry/postgres@3', { kind: 'mcp' }, { kind: 'mcp', name: 'postgres' }],
    ['guardsets://acme/safe-shell', { kind: 'guardsets' }, { kind: 'guardsets' }],
  ];
  for (const [raw, options, expected] of valid) {
    it(`accepts ${raw}`, () => {
      const result = parseReference(raw, options);
      assert.ok(result.ok, JSON.stringify(result));
      assert.equal(result.ref.raw, raw);
      for (const [key, value] of Object.entries(expected as object)) {
        assert.deepEqual((result.ref as unknown as Record<string, unknown>)[key], value, key);
      }
    });
  }

  it('normalises file: paths', () => {
    const result = parseReference('file:./prompts/../prompts/a.md');
    assert.ok(result.ok);
    assert.deepEqual(result.ref, { scheme: 'file', raw: 'file:./prompts/../prompts/a.md', path: 'prompts/a.md' });
  });

  const invalid: [string, Parameters<typeof parseReference>[1], string][] = [
    ['skills:/skillhub/xyz', { kind: 'skills' }, 'invalid-reference'],
    ['skills://skillhub', { kind: 'skills' }, 'invalid-reference'],
    ['skills://SkillHub/xyz', { kind: 'skills' }, 'invalid-reference'],
    ['skills://skillhub/xyz@latest', { kind: 'skills' }, 'invalid-reference'],
    ['skills://skillhub/xyz@1.2.3.4', { kind: 'skills' }, 'invalid-reference'],
    ['skills://skillhub/xyz#sha256-abc', { kind: 'skills' }, 'invalid-reference'],
    ['skills://skillhub/a/b', { kind: 'skills' }, 'invalid-reference'],
    ['agents://acme/helper', {}, 'invalid-reference'],
    ['prompts://acme/reviewer', { kind: 'skills' }, 'reference-kind'],
    ['persona@1', { kind: 'skills' }, 'invalid-reference'],
    ['skills://skillhub/xyz', { fileOnly: true }, 'reference-kind'],
    ['file:', {}, 'invalid-reference'],
    ['file:.', {}, 'invalid-reference'],
    ['file:a b.md', {}, 'invalid-reference'],
    ['file:a\\b.md', {}, 'invalid-reference'],
    ['file:../secret.md', {}, 'file-escape'],
    ['file:a/../../secret.md', {}, 'file-escape'],
    ['file:/etc/passwd', {}, 'file-escape'],
    ['file:~/notes.md', {}, 'file-escape'],
    ['file:C:/notes.md', {}, 'file-escape'],
  ];
  for (const [raw, options, code] of invalid) {
    it(`rejects ${raw} with ${code}`, () => {
      const result = parseReference(raw, options);
      assert.equal(result.ok, false);
      assert.equal(!result.ok && result.code, code);
    });
  }
});

describe('version constraints', () => {
  const versions = ['1.3.0', '1.4.0', '1.4.2', '2.0.0', '2.1.0-beta.1'];
  it('picks the highest release matching a prefix', () => {
    assert.equal(selectVersion(versions, undefined), '2.0.0');
    assert.equal(selectVersion(versions, '1'), '1.4.2');
    assert.equal(selectVersion(versions, '1.4'), '1.4.2');
    assert.equal(selectVersion(versions, '1.3.0'), '1.3.0');
    assert.equal(selectVersion(versions, '3'), undefined);
  });
  it('matches a pre-release only exactly', () => {
    assert.equal(satisfies('2.1.0-beta.1', '2'), false);
    assert.equal(selectVersion(versions, '2.1.0-beta.1'), '2.1.0-beta.1');
  });
  it('orders numerically, not lexically', () => {
    assert.equal(selectVersion(['1.9.0', '1.10.0'], '1'), '1.10.0');
  });
});

describe('file: containment', () => {
  it('rejects a path that escapes the config directory', async () => {
    const result = await validateAgent(agent({ prompt: undefined, prompt_ref: 'file:../outside.md' }), { baseDir: tempDir() });
    assert.deepEqual(at(result, 'file-escape'), ['/prompt_ref']);
  });

  it('rejects a symlink that leads outside the config directory', async () => {
    const outside = tempDir({ 'secret.md': 'outside' });
    const dir = tempDir();
    symlinkSync(join(outside, 'secret.md'), join(dir, 'prompt.md'));
    const result = await validateAgent(agent({ prompt: undefined, prompt_ref: 'file:prompt.md' }), { baseDir: dir });
    assert.deepEqual(codes(result), ['file-escape']);
  });

  it('rejects a symlink inside a referenced directory that leads outside', async () => {
    const outside = tempDir({ 'x.md': 'outside' });
    const dir = tempDir({ 'skills/s/SKILL.md': 'ok' });
    symlinkSync(join(outside, 'x.md'), join(dir, 'skills/s/leak.md'));
    await assert.rejects(new FileResolver(dir).resolve({ scheme: 'file', raw: 'file:skills/s', path: 'skills/s' }), (error) => {
      return error instanceof ResolveError && error.code === 'file-escape';
    });
  });

  it('follows a symlink that stays inside', async () => {
    const dir = tempDir({ 'real/prompt.md': 'hi' });
    symlinkSync(join(dir, 'real/prompt.md'), join(dir, 'prompt.md'));
    const result = await validateAgent(agent({ prompt: undefined, prompt_ref: 'file:prompt.md' }), { baseDir: dir });
    assert.deepEqual(result.diagnostics, []);
  });

  it('reports a missing file', async () => {
    const result = await validateAgent(agent({ skills: ['file:./skills/missing'] }), { baseDir: tempDir() });
    assert.deepEqual(at(result, 'file-not-found'), ['/skills/0']);
  });

  it('accepts files and directories inside', async () => {
    const dir = tempDir({ 'prompts/p.md': 'hi', 'skills/s/SKILL.md': 'skill', 'agents/a.yaml': 'spec: agent/v1' });
    mkdirSync(join(dir, 'skills/empty'));
    writeFileSync(join(dir, 'skills/empty/.keep'), '');
    const result = await validateAgent(
      agent({
        prompt: undefined,
        prompt_ref: 'file:prompts/p.md',
        skills: ['file:./skills/s', 'file:skills/empty'],
        tools: { helper: { type: 'agent', ref: 'file:agents/a.yaml' } },
      }),
      { baseDir: dir },
    );
    assert.deepEqual(result.diagnostics, []);
  });

  it('only accepts file: for sub-agent tools', async () => {
    const result = await validateAgent(agent({ tools: { helper: { type: 'agent', ref: 'skills://skillhub/x' } } }));
    assert.deepEqual(at(result, 'reference-kind'), ['/tools/helper/ref']);
  });

  it('reports each bad reference once, not again as a schema error', async () => {
    const result = await validateAgent(agent({ skills: ['skills://skillhub/x@latest', 'prompts://a/b'] }));
    assert.deepEqual(codes(result), ['invalid-reference', 'reference-kind']);
  });
});
