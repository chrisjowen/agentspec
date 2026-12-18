import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { createWorkflowCrew, type HarnessAdapter } from '@crewcompose/adapter';
import { referenceCapabilities, referenceCrew } from '@crewcompose/adapter/conformance';
import { DirectoryRegistry } from 'crewcompose';
import { workflowPattern } from '../src/index.ts';

const registry = new DirectoryRegistry(fileURLToPath(new URL('../../../../registry', import.meta.url)), { defaultRegistry: 'crewcompose' });

const harness: HarnessAdapter = {
  id: 'fake',
  capabilities: referenceCapabilities,
  crew: referenceCrew,
  prepare() {},
  async createSession() {
    return { send: async () => ({ text: 'done' }), async close() {} };
  },
};

/** A crew whose intake prints two tasks and whose work workflow echoes the task id. */
function crewFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'crewcompose-supervisor-'));
  const intake = `console.log(JSON.stringify({ tasks: [{ id: 't-1' }, { id: 't-2' }] }))`;
  writeFileSync(
    join(dir, 'crew.yaml'),
    `spec: crew/v2
name: supervised
pattern: supervisor@1
supervisor: { intake: { do: command:items, items: tasks }, dispatch: { start: workflow:work, key: "{{item.id}}" } }
commands:
  items: { run: node, args: ["-e", ${JSON.stringify(intake)}], output: json }
  say: { run: node, args: ["-e", "console.log(process.argv[1])", "{{input.item.id}}"] }
workflows:
  work: { stages: [{ id: say, do: command:say, as: said }], output: "{{said}}" }
`,
  );
  return join(dir, 'crew.yaml');
}

describe('supervisor@1', () => {
  it('is the crew/v2 pattern this package provides', () => {
    assert.equal(workflowPattern.id, 'supervisor');
    assert.equal(workflowPattern.major, 1);
  });

  it('is found by createWorkflowCrew when the package is installed, and dispatches each new item once', async () => {
    const crew = await createWorkflowCrew(crewFile(), { adapter: harness, registry });
    await crew.wake();
    await crew.idle();
    await crew.wake();
    await crew.idle();
    const records = await crew.store.list();
    assert.deepEqual(records.map((r) => [r.key, r.status]), [['t-1', 'done'], ['t-2', 'done']]);
  });
});
