import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { createCrew, type HarnessAdapter } from '@crewcompose/adapter';
import { referenceCapabilities, referenceCrew } from '@crewcompose/adapter/conformance';
import { DirectoryRegistry } from 'crewcompose';

const registry = new DirectoryRegistry(fileURLToPath(new URL('../../../../registry', import.meta.url)), { defaultRegistry: 'crewcompose' });

/**
 * A harness that counts, per member, how many sessions it opens and, within each session, how
 * many turns it is sent. A fresh session every iteration reports turn 1 each time; a session
 * reused across iterations would report a rising turn count instead.
 */
function countingAdapter(replies: Record<string, string[]> = {}): { adapter: HarnessAdapter; opens: Record<string, number> } {
  const opens: Record<string, number> = {};
  // Shared across sessions (not reset per open), so a scripted reply is consumed once across the whole run.
  const queues: Record<string, string[]> = Object.fromEntries(Object.entries(replies).map(([member, texts]) => [member, [...texts]]));
  const adapter: HarnessAdapter = {
    id: 'counting',
    capabilities: referenceCapabilities,
    crew: referenceCrew,
    prepare() {},
    async createSession(plan) {
      const member = plan.agent.name;
      opens[member] = (opens[member] ?? 0) + 1;
      let turns = 0;
      return {
        send: async () => {
          turns++;
          const text = queues[member]?.shift();
          return { text: text ?? `turn ${turns}` };
        },
        async close() {},
      };
    },
  };
  return { adapter, opens };
}

function crewFile(dir: string, crew: Record<string, unknown>): string {
  writeFileSync(join(dir, 'crew.yaml'), JSON.stringify(crew));
  return join(dir, 'crew.yaml');
}

describe('loop@1 iteration isolation', () => {
  it('gives a plain-member body a fresh session each iteration', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crewcompose-loop-isolation-'));
    writeFileSync(join(dir, 'worker.yaml'), 'spec: agent/v1\nname: worker\nprompt: You refine the answer.\n');
    const crewPath = crewFile(dir, {
      spec: 'crew/v1',
      name: 'loop-isolation-member',
      pattern: 'loop@1',
      members: { worker: { agent: 'file:./worker.yaml' } },
      loop: { max_iterations: 3, body: 'worker' },
    });
    const { adapter, opens } = countingAdapter();
    const crew = await createCrew(crewPath, { adapter, registry });
    const result = await crew.run('Refine this.');
    await crew.close();

    assert.equal(opens.worker, 3, 'each of the 3 iterations should open its own session for the member body');
    assert.equal(result.text, 'turn 1', "the last iteration's session should have no memory of the earlier iterations");
  });

  it('gives a nested-pattern body a fresh session each iteration too', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crewcompose-loop-isolation-'));
    writeFileSync(join(dir, 'writer.yaml'), 'spec: agent/v1\nname: writer\nprompt: You write release notes.\n');
    writeFileSync(join(dir, 'editor.yaml'), 'spec: agent/v1\nname: editor\nprompt: You edit release notes.\n');
    const crewPath = crewFile(dir, {
      spec: 'crew/v1',
      name: 'loop-isolation-nested',
      pattern: 'loop@1',
      members: { writer: { agent: 'file:./writer.yaml' }, editor: { agent: 'file:./editor.yaml' } },
      loop: { max_iterations: 3, until: { decision: 'pass' }, body: { pattern: 'review@1', review: { generator: 'writer', critic: 'editor' } } },
    });
    const { adapter, opens } = countingAdapter({ editor: ['fail', 'pass'] });
    const crew = await createCrew(crewPath, { adapter, registry });
    const result = await crew.run('Write the release notes.');
    await crew.close();

    assert.equal(result.decision, 'pass');
    assert.equal(opens.writer, 2, 'the generator should get its own session each of the 2 iterations it ran');
    assert.equal(opens.editor, 2, 'the critic should get its own session each of the 2 iterations it ran');
  });
});
