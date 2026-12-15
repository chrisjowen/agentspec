import assert from 'node:assert/strict';
import { it } from 'node:test';
import { liveSmoke } from '@agentspec/adapter/conformance';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { PiAdapter } from '../src/index.ts';

// Optional: runs against a real model through Pi's OpenRouter provider when OPENROUTER_API_KEY is set.
const key = process.env.OPENROUTER_API_KEY;

it('runs a tool call through a real model (OpenRouter)', { skip: key ? false : 'OPENROUTER_API_KEY is not set', timeout: 180_000 }, async () => {
  const adapter = new PiAdapter({
    models: { 'claude-haiku': { model: { provider: 'openrouter', id: 'anthropic/claude-haiku-4.5' }, contextWindow: 200_000 } },
    modelRuntime: async () => {
      const runtime = await ModelRuntime.create({ modelsPath: null });
      await runtime.setRuntimeApiKey('openrouter', key!);
      return runtime;
    },
  });
  const result = await liveSmoke(adapter);
  assert.match(result.text, /pineapple/i);
  assert.ok(result.records.includes('before_tool_call:secret_word=allow'), result.records.join(', '));
});
