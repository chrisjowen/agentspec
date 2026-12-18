import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { validateEvals } from '../src/evals.ts';
import { MemoryRegistry } from '../src/resolver.ts';
import { validateAgent, validateDocument } from '../src/validate.ts';
import { agent, at, codes, PKG, tempDir } from './helpers.ts';

const SUITE = `spec: evals/v1
fixtures:
  tools: { search: { returns: found } }
cases:
  - id: finds
    input: find it
    expect:
      - tool_called: { name: search }
      - judge: { handler: keyword-judge, with: { all: [found] } }
`;

const judges = { 'keyword-judge': { kinds: ['judge' as const], schema: { type: 'object', properties: { all: { type: 'array' } }, additionalProperties: false } }, 'ask-on': { kinds: ['guard' as const] } };
const tools = { search: { type: 'function', description: 'Search.' } };

describe('evals/v1 documents', () => {
  it('validates a standalone suite by its spec', async () => {
    const result = await validateDocument((await import('yaml')).parse(SUITE), { handlers: judges });
    assert.deepEqual(result.diagnostics, []);
  });

  it('rejects unknown keys, a missing input and an expectation with two forms', () => {
    const result = validateEvals({ spec: 'evals/v1', cases: [{ id: 'a', expect: [{ text: { contains: 'x' }, output: { path: 'a', exists: true } }], extra: 1 }] });
    assert.ok(codes(result as never).every((c) => c === 'schema'));
    assert.ok(result.diagnostics.some((d) => d.pointer === '/cases/0/extra'));
  });

  it('reports duplicate ids and checks judges against the catalogue', () => {
    const doc = {
      spec: 'evals/v1',
      cases: [
        { id: 'a', input: 'x', expect: [{ judge: { handler: 'llm-judje' } }] },
        { id: 'a', input: 'x', expect: [{ all: [{ judge: { handler: 'ask-on' } }, { not: { judge: { handler: 'keyword-judge', with: { none: [] } } } }] }] },
      ],
    };
    const result = validateEvals(doc, { handlers: judges });
    assert.deepEqual(at(result as never, 'unknown-handler'), ['/cases/0/expect/0/judge/handler']);
    assert.deepEqual(at(result as never, 'handler-kind'), ['/cases/1/expect/0/all/0/judge/handler']);
    assert.deepEqual(at(result as never, 'handler-with'), ['/cases/1/expect/0/all/1/not/judge/with/none']);
    assert.deepEqual(at(result as never, 'schema'), ['/cases/1/id']);
  });

  it('checks a suite against its subject', () => {
    const subject = agent({ tools, params: { store: { type: 'string' } }, metadata: { starter_prompts: [{ id: 'hi', label: 'Hi', prompt: 'Hi' }] } });
    const doc = {
      spec: 'evals/v1',
      fixtures: { tools: { search: { returns: 1 }, nothing: { returns: 1 } }, members: { a: { returns: 'x' } } },
      cases: [
        { id: 'a', starter: 'hi', params: { store: 7, colour: 'red' }, expect: [{ votes: { path: 'a', equals: 'b' } }] },
        { id: 'b', starter: 'missing', expect: [{ text: { contains: 'x' } }] },
      ],
    };
    const pointers = validateEvals(doc, { subject }).diagnostics.map((d) => d.pointer);
    assert.deepEqual(pointers.sort(), ['/cases/0/expect/0', '/cases/0/params/colour', '/cases/0/params/store', '/cases/1/starter', '/fixtures/members/a', '/fixtures/tools/nothing'].sort());
  });
});

describe('the evals field', () => {
  it('validates the suites it names, reporting problems at the entry', async () => {
    const dir = tempDir({ 'good.yaml': SUITE, 'bad.yaml': 'spec: evals/v1\ncases: [{ id: a, input: x, expect: [{ outcome: { status: ok } }] }]\n' });
    const good = await validateAgent(agent({ tools, evals: ['file:./good.yaml'] }), { baseDir: dir, handlers: judges });
    assert.deepEqual(good.diagnostics, []);
    const bad = await validateAgent(agent({ tools, evals: ['file:./bad.yaml', 'file:./missing.yaml', 'skills://x/y'] }), { baseDir: dir });
    assert.deepEqual(
      bad.diagnostics.map((d) => [d.code, d.pointer]),
      [
        ['evals-invalid', '/evals/0'],
        ['file-not-found', '/evals/1'],
        ['reference-kind', '/evals/2'],
      ],
    );
    assert.match(bad.diagnostics[0]!.message, /bad\.yaml:2:\d+ \[schema\] \/cases\/0\/expect\/0: "outcome" needs a crew/);
  });

  it('resolves registry suites and holds them to the eval lock', async () => {
    const registry = new MemoryRegistry({ 'evals://acme/smoke': { '1.0.0': { 'evals.yaml': SUITE } } });
    const doc = agent({ tools, evals: ['evals://acme/smoke@1'] });
    assert.deepEqual((await validateAgent(doc, { registry })).diagnostics, []);
    const stale = { lockVersion: 1 as const, spec: 'evals/v1' as const, references: { 'evals://acme/smoke@1': { kind: 'evals' as const, version: '1.0.0', url: 'evals://acme/smoke@1.0.0', integrity: `sha256-${'0'.repeat(64)}` } } };
    assert.deepEqual(codes(await validateAgent(doc, { registry, evalsLock: stale })), ['integrity-mismatch']);
  });

  it('writes the eval lock with crewcompose lock --evals', () => {
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: a\nprompt: hi\nevals: [file:./evals.yaml]\n', 'evals.yaml': 'spec: evals/v1\ncases: [{ id: a, input: hi, expect: [{ text: { contains: hi } }] }]\n' });
    const run = (...args: string[]) => spawnSync(process.execPath, [join(PKG, 'src/cli.ts'), 'lock', join(dir, 'config.yaml'), ...args], { encoding: 'utf8' });
    assert.equal(run('--evals').status, 0);
    const lock = JSON.parse(readFileSync(join(dir, 'config.evals.lock'), 'utf8')) as { spec: string; references: Record<string, unknown> };
    assert.equal(lock.spec, 'evals/v1');
    assert.deepEqual(Object.keys(lock.references), ['file:./evals.yaml']);
    assert.equal(run('--evals', '--check').status, 0);
    assert.equal(run().status, 0);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'config.lock'), 'utf8')).references, {});
  });
});
