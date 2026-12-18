import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { validateCrew } from '../src/crew.ts';
import { createLock } from '../src/lock.ts';
import { pointerValues } from '../src/nested.ts';
import { DirectoryRegistry } from '../src/resolver.ts';
import { at, codes, ROOT, tempDir } from './helpers.ts';

const registry = new DirectoryRegistry(join(ROOT, 'registry'), { defaultRegistry: 'crewcompose' });
const dir = tempDir({ 'a.yaml': 'spec: agent/v1\nname: a\nprompt: A.\n', 'b.yaml': 'spec: agent/v1\nname: b\nprompt: B.\n' });
const check = (doc: unknown) => validateCrew(doc, { baseDir: dir, registry });

/** A loop@1 crew whose body is a nested review@1, plus overrides of the loop block. */
function loop(body: unknown = { pattern: 'review@1', review: { generator: 'a', critic: 'b' } }, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    spec: 'crew/v1',
    name: 'nested',
    pattern: 'loop@1',
    members: { a: { agent: 'file:./a.yaml' }, b: { agent: 'file:./b.yaml' } },
    loop: { max_iterations: 2, until: { decision: 'pass' }, body },
    ...extra,
  };
}

describe('nested patterns (composition)', () => {
  it('reads values at pointers, a * standing for every item or value', () => {
    const block = { branches: [{ run: 'a' }, { run: { pattern: 'x' } }], gather: { member: 'c' } };
    assert.deepEqual(pointerValues(block, '/branches/*/run'), [
      { pointer: '/branches/0/run', value: 'a' },
      { pointer: '/branches/1/run', value: { pattern: 'x' } },
    ]);
    assert.deepEqual(pointerValues(block, 'gather'), [{ pointer: '/gather', value: { member: 'c' } }]);
    assert.deepEqual(pointerValues(block, '/nope/*'), []);
  });

  it('accepts a pattern nested in another and reports what it resolved', async () => {
    const result = await check(loop());
    assert.deepEqual(result.diagnostics, []);
    assert.equal(result.pattern?.id, 'loop');
    assert.deepEqual(Object.keys(result.nested ?? {}), ['review@1']);
  });

  it('accepts a member in place of a nested pattern', async () => {
    assert.deepEqual((await check(loop('a'))).diagnostics, []);
  });

  it('accepts hooks on the events of the patterns it nests', async () => {
    const doc = {
      spec: 'crew/v1',
      name: 'nested-events',
      pattern: 'parallel@1',
      members: { a: { agent: 'file:./a.yaml' }, b: { agent: 'file:./b.yaml' } },
      parallel: { branches: [{ key: 'x', run: 'a' }, { key: 'y', run: { pattern: 'loop@1', loop: { max_iterations: 2, body: 'b' } } }] },
      hooks: { on_iteration_end: [{ handler: 'audit-log' }] },
    };
    assert.deepEqual((await check(doc)).diagnostics, []);
  });

  const invalid: [string, Record<string, unknown>, string, string][] = [
    ['an unknown member in a nested block', loop({ pattern: 'review@1', review: { generator: 'a', critic: 'nobody' } }), 'unknown-member', '/loop/body/review/critic'],
    ['an unknown member at a * pointer', { ...loop('a'), pattern: 'parallel@1', loop: undefined, parallel: { branches: [{ key: 'x', run: 'a' }, { key: 'y', run: 'nobody' }] } }, 'unknown-member', '/parallel/branches/1/run'],
    ['a nested block that fails its schema', loop({ pattern: 'review@1', review: { generator: 'a' } }), 'pattern-block', '/loop/body/review'],
    ['a missing required nested block', loop({ pattern: 'review@1' }), 'pattern-block', '/loop/body'],
    ['an unknown key in a nested pattern', loop({ pattern: 'review@1', review: { generator: 'a', critic: 'b' }, extra: 1 }), 'unknown-key', '/loop/body/extra'],
    ['a nested pattern that does not resolve', loop({ pattern: 'nope@1', nope: {} }), 'pattern-unresolved', '/loop/body/pattern'],
    ['a nested reference of the wrong kind', loop({ pattern: 'agent://crewcompose/security-reviewer@1' }), 'reference-kind', '/loop/body/pattern'],
  ];
  for (const [name, doc, code, pointer] of invalid) {
    it(`rejects ${name}`, async () => {
      const result = await check(Object.fromEntries(Object.entries(doc).filter(([, v]) => v !== undefined)));
      assert.ok(codes(result).includes(code), `expected ${code}, got ${JSON.stringify(result.diagnostics)}`);
      assert.ok(at(result, code).includes(pointer), `expected ${code} at ${pointer}, got ${JSON.stringify(result.diagnostics)}`);
    });
  }

  it('locks nested patterns with the crew', async () => {
    const { lock, diagnostics } = await createLock(loop(), { baseDir: dir, registry });
    assert.deepEqual(diagnostics, []);
    assert.deepEqual(Object.keys(lock.references).sort(), ['file:./a.yaml', 'file:./b.yaml', 'loop@1', 'review@1']);
    assert.equal(lock.references['review@1']!.kind, 'pattern');
  });
});
