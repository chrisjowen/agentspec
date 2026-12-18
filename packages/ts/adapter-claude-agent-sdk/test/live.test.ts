import assert from 'node:assert/strict';
import { it } from 'node:test';
import { liveCrewSmoke, liveSmoke } from '@crewcompose/adapter/conformance';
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

const live = () =>
  new ClaudeAgentSdkAdapter({
    models: { 'claude-haiku': { model: 'anthropic/claude-haiku-4.5', contextWindow: 200_000 } },
    maxTurns: 8,
    sdkOptions: { env: { ...process.env, ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_AUTH_TOKEN: key!, ANTHROPIC_API_KEY: '' } },
  });

it('runs a committee crew through the real CLI and model (OpenRouter)', { skip: key ? false : 'OPENROUTER_API_KEY is not set', timeout: 300_000 }, async () => {
  const { result, records } = await liveCrewSmoke(live(), 'committee');
  assert.equal(result.decision, 'approve', JSON.stringify(result.votes));
  assert.ok(records.includes('live-committee: before_vote=allow'), records.join(', '));
});

it('runs an orchestrator crew with a native sub-agent through the real CLI and model (OpenRouter)', { skip: key ? false : 'OPENROUTER_API_KEY is not set', timeout: 300_000 }, async () => {
  const { result, records } = await liveCrewSmoke(live(), 'orchestrator');
  assert.match(result.text, /pineapple/i);
  assert.ok(records.includes('live-orchestrator: before_message:lead->helper=allow'), records.join(', '));
  assert.ok(records.includes('helper: before_tool_call:secret_word=allow'), records.join(', '));
});
