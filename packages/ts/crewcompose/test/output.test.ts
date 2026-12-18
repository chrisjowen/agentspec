import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createLock } from '../src/lock.ts';
import { DirectoryRegistry, MemoryRegistry } from '../src/resolver.ts';
import { validateAgent } from '../src/validate.ts';
import { agent, at, codes, ROOT, tempDir } from './helpers.ts';

const registry = new DirectoryRegistry(join(ROOT, 'registry'), { defaultRegistry: 'crewcompose' });
const verdict = { type: 'object', required: ['verdict'], properties: { verdict: { enum: ['pass', 'fail'] }, summary: { type: 'string' } } };
const ui = (extra: Record<string, unknown> = {}) => agent({ extensions: ['ui@1'], ui: { library: 'ui-lib://crewcompose/openui@1' }, output: { kind: 'ui' }, ...extra });

describe('output (agent/v1 §5.2)', () => {
  it('accepts an inline schema, a text pointer and retries', async () => {
    const result = await validateAgent(agent({ output: { schema: verdict, text: '/summary', on_invalid: { retries: 2 } } }));
    assert.deepEqual(result.diagnostics, []);
  });

  it('needs exactly one of schema and schema_ref for kind json', async () => {
    assert.deepEqual(at(await validateAgent(agent({ output: { kind: 'json' } })), 'output-schema'), ['/output']);
    const both = await validateAgent(agent({ output: { schema: verdict, schema_ref: 'file:./s.json' } }));
    assert.ok(codes(both).includes('output-schema'));
  });

  it('rejects a schema that does not compile', async () => {
    const result = await validateAgent(agent({ output: { schema: { $ref: '#/$defs/missing' } } }));
    assert.deepEqual(at(result, 'output-schema'), ['/output/schema']);
  });

  it('rejects unknown keys, a bad pointer and a bad kind', async () => {
    const result = await validateAgent(agent({ output: { schema: verdict, text: 'summary', kind: 'xml', strict: true } }));
    assert.deepEqual(at(result, 'schema').sort(), ['/output/kind', '/output/strict', '/output/text']);
  });

  it('reads schema_ref from a file: and compiles it', async () => {
    const dir = tempDir({ 'schemas/ok.json': JSON.stringify(verdict), 'schemas/bad.yaml': 'type: 42\n' });
    assert.deepEqual((await validateAgent(agent({ output: { schema_ref: 'file:./schemas/ok.json' } }), { baseDir: dir })).diagnostics, []);
    const bad = await validateAgent(agent({ output: { schema_ref: 'file:./schemas/bad.yaml' } }), { baseDir: dir });
    assert.deepEqual(at(bad, 'output-schema'), ['/output/schema_ref']);
    const missing = await validateAgent(agent({ output: { schema_ref: 'file:./schemas/none.json' } }), { baseDir: dir });
    assert.deepEqual(codes(missing), ['file-not-found']);
  });

  it('accepts schemas:// and rejects other kinds for schema_ref', async () => {
    assert.deepEqual((await validateAgent(agent({ output: { schema_ref: 'schemas://crewcompose/review-verdict@1' } }), { registry })).diagnostics, []);
    const wrong = await validateAgent(agent({ output: { schema_ref: 'skills://crewcompose/review-verdict@1' } }), { registry });
    assert.ok(codes(wrong).includes('reference-kind'));
  });

  it('needs ui@1 for kind ui, and takes no schema of its own', async () => {
    const result = await validateAgent(agent({ output: { kind: 'ui', schema: verdict } }), { registry });
    assert.deepEqual(at(result, 'output-kind').sort(), ['/output/kind', '/output/schema']);
  });

  it('accepts a ui answer from a library the ui@1 block names', async () => {
    const result = await validateAgent(ui({ ui: { library: 'ui-lib://crewcompose/openui@1', components: ['card', 'acme.*'], fallback: 'text' } }), { registry });
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(result.extensions.map((e) => e.id), ['ui']);
  });

  it('checks ui.library like a core reference', async () => {
    const wrong = await validateAgent(ui({ ui: { library: 'ext://crewcompose/openui@1' } }), { registry });
    assert.deepEqual(at(wrong, 'reference-kind'), ['/ui/library']);
    const escape = await validateAgent(ui({ ui: { library: 'file:../lib' } }), { registry, baseDir: tempDir() });
    assert.deepEqual(at(escape, 'file-escape'), ['/ui/library']);
  });

  it('rejects a library that is not a valid ui-library/v1 manifest', async () => {
    const reg = new MemoryRegistry({
      'ext://crewcompose/ui': { '1.0.0': { 'extension.yaml': (await import('node:fs')).readFileSync(join(ROOT, 'registry/ext/crewcompose/ui/1.0.0/extension.yaml'), 'utf8') } },
      'ui-lib://crewcompose/broken': { '1.0.0': { 'library.yaml': 'spec: ui-library/v1\nid: broken\nversion: 1.0.0\n' } },
      'ui-lib://crewcompose/badschema': { '1.0.0': { 'library.yaml': 'spec: ui-library/v1\nid: badschema\nversion: 1.0.0\nschema: { $ref: "#/nope" }\n' } },
    }, { defaultRegistry: 'crewcompose' });
    for (const name of ['broken', 'badschema']) {
      const result = await validateAgent(ui({ ui: { library: `ui-lib://crewcompose/${name}@1` } }), { registry: reg });
      assert.deepEqual(at(result, 'output-schema'), ['/ui/library'], name);
    }
  });

  it('accepts match: { component } on after_ui guards', async () => {
    const result = await validateAgent(ui({ guards: { after_ui: [{ handler: 'deny-forms', match: { component: ['form', 'acme.*'] } }] } }), { registry });
    assert.deepEqual(result.diagnostics, []);
  });

  it('locks the output schema and the ui library', async () => {
    const dir = tempDir({ 's.json': JSON.stringify(verdict) });
    const json = await createLock(agent({ output: { schema_ref: 'file:./s.json' } }), { baseDir: dir });
    assert.deepEqual(Object.keys(json.lock.references), ['file:./s.json']);
    const { lock, diagnostics } = await createLock(ui(), { baseDir: dir, registry });
    assert.deepEqual(diagnostics, []);
    assert.deepEqual(Object.keys(lock.references).sort(), ['ui-lib://crewcompose/openui@1', 'ui@1']);
    assert.equal(lock.references['ui-lib://crewcompose/openui@1']!.url, 'ui-lib://crewcompose/openui@1.0.0');
  });
});
