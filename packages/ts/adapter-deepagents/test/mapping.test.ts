import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { BindingError, createAgent, HandlerRegistry } from '@crewcompose/adapter';
import { CONFORMANCE_DIR, ScriptedModel } from '@crewcompose/adapter/conformance';
import { DeepAgentsAdapter, defaultResolveModel } from '../src/index.ts';
import { ScriptedChatModel } from '../src/testing.ts';

function agentFile(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'crewcompose-deepagents-'));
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
    if (result.status !== 'ok') return;
    assert.deepEqual({ text: result.text, parts: result.parts, model: result.model, ended: result.ended }, { text: 'ok', parts: [{ type: 'text', text: 'ok' }], model: 'gpt-5', ended: false });
    assert.deepEqual(calls, [['openai:gpt-5', 'high']]);
  });

  it('leaves a model string to deepagents when no reasoning is asked for', async () => {
    assert.equal(await defaultResolveModel('anthropic:claude-sonnet-5', undefined), 'anthropic:claude-sonnet-5');
  });

  it('refuses agents whose preferred models it cannot serve', async () => {
    await assert.rejects(createAgent(agentFile('spec: agent/v1\nname: a\nprompt: Hi.\nmodel: { prefer: [mistral-large] }\n'), { adapter: new DeepAgentsAdapter() }), BindingError);
  });

  it('refuses an MCP image the agent\'s io.input does not accept, and tells the model', async () => {
    const script = new ScriptedModel();
    script.push([{ tool_calls: [{ name: 'snapshot', mcp: 'fixture', args: {} }] }, { text: 'no image' }]);
    const results: unknown[] = [];
    const handlers = new HandlerRegistry().hook('record', (event) => {
      results.push(event.data.isError);
    });
    const path = agentFile(`spec: agent/v1\nname: a\nprompt: Snap.\nmcp:\n  fixture: { command: node, args: [${JSON.stringify(join(CONFORMANCE_DIR, 'fixtures', 'mcp-server.mjs'))}] }\nhooks: { after_tool_call: [{ handler: record }] }\n`);
    const agent = await createAgent(path, { adapter: new DeepAgentsAdapter({ model: new ScriptedChatModel(script), onNotice: () => {} }), handlers });
    assert.equal((await agent.run('snap')).status, 'ok');
    assert.ok(script.seen.some((text) => text.includes('io.input')), script.seen.join('\n'));
    assert.deepEqual(script.media, []);
    assert.deepEqual(results, [true]);
  });
});
