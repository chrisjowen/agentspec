import assert from 'node:assert/strict';
import { it } from 'node:test';
import { liveCrewSmoke, liveSmoke } from '@crewcompose/adapter/conformance';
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

const live = () =>
  new PiAdapter({
    models: { 'claude-haiku': { model: { provider: 'openrouter', id: 'anthropic/claude-haiku-4.5' }, contextWindow: 200_000 } },
    modelRuntime: async () => {
      const runtime = await ModelRuntime.create({ modelsPath: null });
      await runtime.setRuntimeApiKey('openrouter', key!);
      return runtime;
    },
  });

it('runs a committee crew through a real model (OpenRouter)', { skip: key ? false : 'OPENROUTER_API_KEY is not set', timeout: 240_000 }, async () => {
  const { result, records } = await liveCrewSmoke(live(), 'committee');
  assert.equal(result.decision, 'approve', JSON.stringify(result.votes));
  assert.ok(records.includes('live-committee: before_vote=allow'), records.join(', '));
});

it('runs an orchestrator crew with a coordinated delegate through a real model (OpenRouter)', { skip: key ? false : 'OPENROUTER_API_KEY is not set', timeout: 240_000 }, async () => {
  const { result, records } = await liveCrewSmoke(live(), 'orchestrator');
  assert.match(result.text, /pineapple/i);
  assert.ok(records.includes('live-orchestrator: before_message:lead->helper=allow'), records.join(', '));
  assert.ok(records.includes('helper: before_tool_call:secret_word=allow'), records.join(', '));
});
