import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { BindingError, createAgent } from '@agentspec/adapter';
import { ScriptedModel } from '@agentspec/adapter/conformance';
import { DeepAgentsAdapter, defaultResolveModel } from '../src/index.ts';
import { ScriptedChatModel } from '../src/testing.ts';

function agentFile(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'agentspec-deepagents-'));
  writeFileSync(join(dir, 'config.yaml'), yaml);
  return join(dir, 'config.yaml');
}

describe('Deep Agents model mapping', () => {
  it('resolves the first servable family with the agent reasoning level', async () => {
    const script = new ScriptedModel();
    script.push([{ text: 'ok' }]);
    const calls: [string, string | undefined][] = [];
    const adapter = new DeepAgentsAdapter({
      resolveModel: (model, reasoning) => {
        calls.push([model, reasoning]);
        return new ScriptedChatModel(script);
      },
    });
    const agent = await createAgent(agentFile('spec: agent/v1\nname: a\nprompt: Hi.\nmodel: { prefer: [mistral-large, gpt-5], reasoning: high }\n'), { adapter });
    const result = await agent.run('hi');
    assert.equal(result.status, 'ok');
    assert.deepEqual({ text: result.status === 'ok' ? result.text : undefined, model: result.status === 'ok' ? result.model : undefined, ended: result.ended }, { text: 'ok', model: 'gpt-5', ended: false });
    assert.deepEqual(calls, [['openai:gpt-5', 'high']]);
  });

  it('leaves a model string to deepagents when no reasoning is asked for', async () => {
    assert.equal(await defaultResolveModel('anthropic:claude-sonnet-5', undefined), 'anthropic:claude-sonnet-5');
  });

  it('refuses agents whose preferred models it cannot serve', async () => {
    await assert.rejects(createAgent(agentFile('spec: agent/v1\nname: a\nprompt: Hi.\nmodel: { prefer: [mistral-large] }\n'), { adapter: new DeepAgentsAdapter() }), BindingError);
  });
});
