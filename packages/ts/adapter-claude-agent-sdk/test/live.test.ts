import assert from 'node:assert/strict';
import { it } from 'node:test';
import { liveSmoke } from '@agentspec/adapter/conformance';
import { ClaudeAgentSdkAdapter } from '../src/index.ts';

// Optional: runs the real Claude Code CLI against OpenRouter's Anthropic-compatible API
// when OPENROUTER_API_KEY is set.
const key = process.env.OPENROUTER_API_KEY;

it('runs a tool call through the real CLI and model (OpenRouter)', { skip: key ? false : 'OPENROUTER_API_KEY is not set', timeout: 240_000 }, async () => {
  const adapter = new ClaudeAgentSdkAdapter({
    models: { 'claude-haiku': { model: 'anthropic/claude-haiku-4.5', contextWindow: 200_000 } },
    maxTurns: 6,
    sdkOptions: {
      env: { ...process.env, ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_AUTH_TOKEN: key!, ANTHROPIC_API_KEY: '' },
    },
  });
  const result = await liveSmoke(adapter);
  assert.match(result.text, /pineapple/i);
  assert.ok(result.records.includes('before_tool_call:secret_word=allow'), result.records.join(', '));
});
