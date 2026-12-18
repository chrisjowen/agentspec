import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { HarnessAdapter } from '../src/adapter.ts';
import { CONFORMANCE_DIR, referenceAdapter, referenceCapabilities, runScenario, type ScriptedModel } from '../src/conformance/index.ts';

const resumed = join(CONFORMANCE_DIR, 'scenarios', '116-session-resume-memory.yaml');

/** The reference adapter, but its sessions drop the stored turns they are seeded with. */
function ignoresHistory(model: ScriptedModel, capabilities = referenceCapabilities): HarnessAdapter {
  const adapter = referenceAdapter(model);
  return { ...adapter, capabilities, createSession: (plan) => adapter.createSession({ ...plan, history: [] }) };
}

describe('the conformance runner', () => {
  it('fails a harness that claims native resume but never gives the model the stored turns', async () => {
    await assert.rejects(runScenario(resumed, { name: 'deaf', adapter: (model) => ignoresHistory(model) }), /resumed session should have shown "My name is Ada\."/);
  });

  it('passes the reference harness, which gives the model the stored turns as prior messages', async () => {
    await runScenario(resumed, { name: 'reference', adapter: referenceAdapter });
  });

  it('passes a harness that resumes by emulation: the core puts the stored turns in its prompt', async () => {
    const emulated = { ...referenceCapabilities, 'sessions.resume': { support: 'emulated' as const, note: 'In the prompt.' } };
    await runScenario(resumed, { name: 'emulated', adapter: (model) => ignoresHistory(model, emulated) });
  });
});
