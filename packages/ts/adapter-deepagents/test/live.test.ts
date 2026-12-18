import assert from 'node:assert/strict';
import { it } from 'node:test';
import { liveCrewSmoke, liveSmoke } from '@crewcompose/adapter/conformance';
import { ChatOpenAI } from '@langchain/openai';
import { DeepAgentsAdapter } from '../src/index.ts';

// Optional: runs against a real model through OpenRouter when OPENROUTER_API_KEY is set
// (for example `wh-vault run --only OPENROUTER_API_KEY -- npx moon run adapter-deepagents:test`).
const key = process.env.OPENROUTER_API_KEY;

it('runs a tool call through a real model (OpenRouter)', { skip: key ? false : 'OPENROUTER_API_KEY is not set', timeout: 180_000 }, async () => {
  const model = new ChatOpenAI({ model: 'anthropic/claude-haiku-4.5', apiKey: key!, configuration: { baseURL: 'https://openrouter.ai/api/v1' } });
  const result = await liveSmoke(new DeepAgentsAdapter({ models: { 'claude-haiku': { model, contextWindow: 200_000 } } }));
  assert.match(result.text, /pineapple/i);
  assert.ok(result.records.includes('before_tool_call:secret_word=allow'), result.records.join(', '));
});

const live = () => new DeepAgentsAdapter({ models: { 'claude-haiku': { model: new ChatOpenAI({ model: 'anthropic/claude-haiku-4.5', apiKey: key!, configuration: { baseURL: 'https://openrouter.ai/api/v1' } }), contextWindow: 200_000 } } });

it('runs a committee crew through a real model (OpenRouter)', { skip: key ? false : 'OPENROUTER_API_KEY is not set', timeout: 240_000 }, async () => {
  const { result, records } = await liveCrewSmoke(live(), 'committee');
  assert.equal(result.decision, 'approve', JSON.stringify(result.votes));
  assert.ok(records.includes('live-committee: before_vote=allow'), records.join(', '));
});

it('runs an orchestrator crew with a native sub-agent through a real model (OpenRouter)', { skip: key ? false : 'OPENROUTER_API_KEY is not set', timeout: 240_000 }, async () => {
  const { result, records } = await liveCrewSmoke(live(), 'orchestrator');
  assert.match(result.text, /pineapple/i);
  assert.ok(records.includes('live-orchestrator: before_message:lead->helper=allow'), records.join(', '));
  assert.ok(records.includes('helper: before_tool_call:secret_word=allow'), records.join(', '));
});
