import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { createCrew, type HarnessAdapter } from '@crewcompose/adapter';
import { referenceCapabilities, referenceCrew } from '@crewcompose/adapter/conformance';
import { DirectoryRegistry } from 'crewcompose';
import { reduce } from '../src/index.ts';

const registry = new DirectoryRegistry(fileURLToPath(new URL('../../../../registry', import.meta.url)), { defaultRegistry: 'crewcompose' });

/** A harness whose agents answer with their own prompt, so each branch's result says who gave it, whatever the order. */
const echo: HarnessAdapter = {
  id: 'echo',
  capabilities: referenceCapabilities,
  crew: referenceCrew,
  prepare() {},
  async createSession(plan) {
    return { send: async (input) => ({ text: `${plan.prompt.split('\n')[0]} <- ${input.split('\n')[0]}` }), async close() {} };
  },
};

function crewFile(parallel: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'crewcompose-parallel-'));
  for (const name of ['a', 'b', 'c']) writeFileSync(join(dir, `${name}.yaml`), `spec: agent/v1\nname: ${name}\nprompt: I am ${name}.\n`);
  const crew = { spec: 'crew/v1', name: 'fan-out', pattern: 'parallel@1', members: { a: { agent: 'file:./a.yaml' }, b: { agent: 'file:./b.yaml' }, c: { agent: 'file:./c.yaml' } }, parallel };
  writeFileSync(join(dir, 'crew.yaml'), JSON.stringify(crew));
  return join(dir, 'crew.yaml');
}

describe('parallel@1', () => {
  it('keeps each branch result under its own key, a task ahead of the input', async () => {
    const crew = await createCrew(crewFile({ branches: [{ key: 'x', run: 'a', task: 'Do X.' }, { key: 'y', run: 'b' }], gather: { reducer: 'json' } }), { adapter: echo, registry });
    const result = await crew.run('The input.');
    assert.deepEqual(result.outputs, { x: 'I am a. <- Do X.', y: 'I am b. <- The input.' });
    assert.equal(result.text, reduce(result.outputs!, 'json'));
  });

  it('runs a nested pattern as a branch', async () => {
    const crew = await createCrew(
      crewFile({ branches: [{ key: 'x', run: 'a' }, { key: 'y', run: { pattern: 'review@1', review: { generator: 'b', critic: 'c' } } }], gather: { member: 'c' } }),
      { adapter: echo, registry },
    );
    const result = await crew.run('The input.');
    assert.deepEqual(result.outputs, { x: 'I am a. <- The input.', y: 'I am b. <- The input.' });
    assert.match(result.text, /^I am c\. <- The input\./);
  });

  it('refuses two branches with one key, or one member in two branches', async () => {
    await assert.rejects(createCrew(crewFile({ branches: [{ key: 'x', run: 'a' }, { key: 'x', run: 'b' }] }), { adapter: echo, registry }), /every branch needs its own key/);
    await assert.rejects(createCrew(crewFile({ branches: [{ key: 'x', run: 'a' }, { key: 'y', run: 'a' }] }), { adapter: echo, registry }), /runs two branches/);
  });

  it('refuses a harness that cannot run sessions at once', async () => {
    const serial = { ...echo, crew: { ...referenceCrew, parallel_sessions: false } };
    await assert.rejects(createCrew(crewFile({ branches: [{ key: 'x', run: 'a' }, { key: 'y', run: 'b' }] }), { adapter: serial, registry }), /lacks parallel_sessions/);
  });
});
