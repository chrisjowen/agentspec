import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HttpRegistry } from '../src/http-registry.ts';
import { createLock } from '../src/lock.ts';
import { iconProblem, isSpdxExpression, unsafeSvg } from '../src/metadata.ts';
import { parseReference, type RegistryReference } from '../src/reference.ts';
import { validateCrew } from '../src/crew.ts';
import { validateAgent } from '../src/validate.ts';
import { agent, at, codes, ROOT, tempDir } from './helpers.ts';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="url(#g)"/></svg>';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

const metadata = (extra: Record<string, unknown> = {}) => ({
  title: 'Support Desk',
  owner: { name: 'Acme', url: 'https://acme.example', email: 'agents@acme.example' },
  license: 'Apache-2.0 OR MIT',
  tags: ['support', 'e-commerce'],
  links: { repository: 'https://github.com/acme/agents', support: 'mailto:help@acme.example' },
  maturity: 'beta',
  starter_prompts: [{ id: 'hello', label: 'Say hello', prompt: 'Hello!' }],
  ...extra,
});

describe('catalogue metadata', () => {
  it('accepts a full metadata block', async () => {
    const result = await validateAgent(agent({ metadata: metadata() }));
    assert.deepEqual(result.diagnostics, []);
  });

  it('rejects unknown keys and bad shapes', async () => {
    const result = await validateAgent(agent({ metadata: { title: '', rating: 5, tags: ['Not Valid'], maturity: 'alpha' } }));
    assert.deepEqual([...new Set(codes(result))], ['schema']);
    assert.ok(at(result, 'schema').includes('/metadata/rating'));
  });

  it('checks SPDX expression syntax', async () => {
    for (const good of ['MIT', 'Apache-2.0 OR MIT', '(MIT AND BSD-3-Clause) OR GPL-2.0+', 'GPL-2.0-only WITH Classpath-exception-2.0', 'LicenseRef-Acme-1', 'DocumentRef-x:LicenseRef-y']) {
      assert.ok(isSpdxExpression(good), good);
    }
    for (const bad of ['', 'MIT OR', 'AND MIT', '(MIT', 'MIT)', 'Apache 2.0', 'MIT WITH', 'MIT / BSD']) assert.ok(!isSpdxExpression(bad), bad);
    const result = await validateAgent(agent({ metadata: { license: 'Apache 2' } }));
    assert.deepEqual(at(result, 'metadata-license'), ['/metadata/license']);
  });

  it('accepts safe icons and rejects unsafe ones', async () => {
    assert.equal(unsafeSvg(SVG), undefined);
    assert.match(unsafeSvg('<svg><script>alert(1)</script></svg>')!, /script/);
    assert.match(unsafeSvg('<svg onload="x()"></svg>')!, /event handler/);
    assert.match(unsafeSvg('<svg><image href="https://evil.example/a.png"/></svg>')!, /outside/);
    assert.match(unsafeSvg('<svg><rect fill="url(https://evil.example/x)"/></svg>')!, /outside/);
    assert.match(unsafeSvg('<!DOCTYPE svg><svg></svg>')!, /DOCTYPE/);
    assert.equal(iconProblem('icon.png', PNG), undefined);
    assert.match(iconProblem('icon.png', Buffer.from('not a png'))!, /not a PNG/);
    assert.match(iconProblem('icon.gif', PNG)!, /\.png or \.svg/);
    assert.match(iconProblem('icon.svg', Buffer.alloc(300 * 1024, 32))!, /at most/);

    const dir = tempDir({ 'icon.svg': SVG, 'bad.svg': '<svg><script/></svg>', 'fake.png': 'text' });
    assert.deepEqual((await validateAgent(agent({ metadata: { icon: 'file:./icon.svg' } }), { baseDir: dir })).diagnostics, []);
    assert.deepEqual((await validateAgent(agent({ metadata: { icon: 'https://acme.example/icon.png' } }), { baseDir: dir })).diagnostics, []);
    for (const icon of ['file:./bad.svg', 'file:./fake.png']) {
      assert.deepEqual(at(await validateAgent(agent({ metadata: { icon } }), { baseDir: dir }), 'metadata-icon'), ['/metadata/icon'], icon);
    }
    assert.deepEqual(codes(await validateAgent(agent({ metadata: { icon: 'file:./missing.svg' } }), { baseDir: dir })), ['file-not-found']);
    assert.deepEqual(codes(await validateAgent(agent({ metadata: { icon: 'file:../escape.svg' } }), { baseDir: dir })), ['file-escape']);
    assert.deepEqual(at(await validateAgent(agent({ metadata: { icon: 'http://acme.example/icon.png' } }), { baseDir: dir }), 'schema')[0], '/metadata/icon');
  });

  it('locks a file: icon like any reference, and never the eval suites', async () => {
    const dir = tempDir({ 'icon.svg': SVG, 'evals.yaml': 'spec: evals/v1\ncases: [{ id: a, input: hi, expect: [{ text: { contains: hi } }] }]\n' });
    const doc = agent({ metadata: { icon: 'file:./icon.svg' }, evals: ['file:./evals.yaml'] });
    const { lock } = await createLock(doc, { baseDir: dir });
    assert.deepEqual(Object.keys(lock.references), ['file:./icon.svg']);
    const evalsLock = await createLock(doc, { baseDir: dir, evals: true });
    assert.equal(evalsLock.lock.spec, 'evals/v1');
    assert.deepEqual(Object.keys(evalsLock.lock.references), ['file:./evals.yaml']);
  });

  it('requires the default locale in localised strings', async () => {
    const ok = await validateAgent(agent({ metadata: { title: { en: 'Desk', fr: 'Bureau' }, starter_prompts: [{ label: { en: 'Hi', fr: 'Salut' }, prompt: 'Hi' }] } }));
    assert.deepEqual(ok.diagnostics, []);
    const french = await validateAgent(agent({ metadata: { default_locale: 'fr', title: { fr: 'Bureau' } } }));
    assert.deepEqual(french.diagnostics, []);
    const missing = await validateAgent(agent({ metadata: { title: { fr: 'Bureau' }, starter_prompts: [{ label: 'Hi', prompt: { de: 'Hallo' } }] } }));
    assert.deepEqual(at(missing, 'metadata-locale'), ['/metadata/starter_prompts/0/prompt', '/metadata/title']);
  });

  it("checks starter prompts' params against the agent's params", async () => {
    const params = { store: { type: 'string' }, limit: { type: 'integer', minimum: 1 } };
    const ok = await validateAgent(agent({ params, metadata: { starter_prompts: [{ label: 'a', prompt: 'a', params: { store: 'Acme' } }] } }));
    assert.deepEqual(ok.diagnostics, []);
    const bad = await validateAgent(
      agent({
        params,
        metadata: {
          starter_prompts: [
            { id: 'x', label: 'a', prompt: 'a', params: { colour: 'red', limit: 0 } },
            { id: 'x', label: 'b', prompt: 'b' },
          ],
        },
      }),
    );
    assert.deepEqual(at(bad, 'metadata-params'), ['/metadata/starter_prompts/0/params/colour', '/metadata/starter_prompts/0/params/limit']);
    assert.deepEqual(at(bad, 'schema'), ['/metadata/starter_prompts/1/id']);
  });

  it('applies to crew files, whose starter prompts take no params', async () => {
    const crew = {
      spec: 'crew/v1',
      name: 'panel',
      pattern: 'file:./pattern',
      members: { a: { agent: 'file:./a.yaml' } },
      metadata: { title: 'Panel', license: 'MIT', starter_prompts: [{ label: 'Go', prompt: 'Go', params: { x: 1 } }] },
    };
    const result = await validateCrew(crew);
    assert.deepEqual(at(result, 'metadata-params'), ['/metadata/starter_prompts/0/params/x']);
  });

  it("serves parts' metadata in the reference registry server's index", async () => {
    const dir = tempDir({
      'agent/acme/desk/1.0.0/config.yaml': `spec: agent/v1\nname: desk\nprompt: hi\nmetadata: { title: Desk, license: MIT, icon: file:./icon.svg }\n`,
      'agent/acme/desk/1.0.0/icon.svg': SVG,
    });
    const child = spawn(process.execPath, [join(ROOT, 'conformance/fixtures/registry-server.mjs'), dir], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      const url = await new Promise<string>((resolve) => child.stdout.on('data', (chunk: Buffer) => resolve(/ready (\S+)/.exec(chunk.toString())![1]!)));
      const ref = (parseReference('agent://acme/desk', { kind: 'agent' }) as { ref: RegistryReference }).ref;
      const versions = await new HttpRegistry(url, { cacheDir: false }).versions(ref);
      assert.deepEqual(versions['1.0.0']?.metadata, { title: 'Desk', license: 'MIT', icon: 'icon.svg' });
    } finally {
      child.kill();
    }
  });
});
