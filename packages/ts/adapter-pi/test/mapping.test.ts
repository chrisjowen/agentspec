import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { BindingError, createAgent } from '@agentspec/adapter';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { PiAdapter, thinkingLevel } from '../src/index.ts';

function agentFile(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'agentspec-pi-'));
  writeFileSync(join(dir, 'config.yaml'), yaml);
  return join(dir, 'config.yaml');
}

describe('Pi model mapping', () => {
  it('passes agent/v1 reasoning levels through as Pi thinking levels', () => {
    assert.equal(thinkingLevel('xhigh'), 'xhigh');
    assert.equal(thinkingLevel(undefined), undefined);
  });

  it('fails the session when the chosen model is not in the Pi model runtime', async () => {
    const adapter = new PiAdapter({
      models: { 'claude-haiku': { model: { provider: 'nowhere', id: 'nothing' }, contextWindow: 200_000 } },
      modelRuntime: () => ModelRuntime.create({ modelsPath: null, allowModelNetwork: false, refreshOnCreate: false }),
    });
    const agent = await createAgent(agentFile('spec: agent/v1\nname: a\nprompt: Hi.\nmodel: { prefer: [claude-haiku] }\n'), { adapter });
    await assert.rejects(agent.startSession(), BindingError);
  });

  it('refuses agents whose preferred models it cannot serve', async () => {
    await assert.rejects(createAgent(agentFile('spec: agent/v1\nname: a\nprompt: Hi.\nmodel: { prefer: [mistral-large] }\n'), { adapter: new PiAdapter() }), BindingError);
  });
});
