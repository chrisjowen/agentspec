import assert from 'node:assert/strict';
import { it } from 'node:test';
import { liveSmoke } from '@agentspec/adapter/conformance';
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
