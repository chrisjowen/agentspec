/**
 * Runs the repository's research crew (examples/research-crew/crew.yaml) on Deep Agents:
 * the lead delegates to the researcher and the writer, which run as deepagents sub-agents.
 *
 *   node --conditions=crewcompose-source examples/research-crew.ts          # offline: a scripted fake model
 *   node --conditions=crewcompose-source examples/research-crew.ts --live   # a real model through OpenRouter
 *
 * --live reads OPENROUTER_API_KEY, e.g. `wh-vault run --only OPENROUTER_API_KEY -- node ... --live`.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCrew, HandlerRegistry } from '@crewcompose/adapter';
import { ScriptedModel } from '@crewcompose/adapter/conformance';
import { ChatOpenAI } from '@langchain/openai';
import { DirectoryRegistry } from 'crewcompose';
import { DeepAgentsAdapter } from '../src/index.ts';
import { ScriptedChatModel } from '../src/testing.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const live = process.argv.includes('--live');

// The model: one script for the whole crew offline, or a real one.
const script = new ScriptedModel();
script.push([
  { tool_calls: [{ name: 'researcher', args: { prompt: 'How did widget prices change in 2026? Cite sources.' } }] },
  { tool_calls: [{ name: 'search_web', args: { q: 'widget prices 2026' } }] },
  { text: 'Widget prices fell 8% in 2026 (https://example.com/widgets-2026).' },
  { tool_calls: [{ name: 'writer', args: { prompt: 'Write a brief: widget prices fell 8% in 2026 (https://example.com/widgets-2026).' } }] },
  { text: 'Widget prices fell 8% over 2026, mostly on cheaper parts [1].\n\n[1] https://example.com/widgets-2026' },
  { text: 'Widget prices fell 8% over 2026, mostly on cheaper parts [1].\n\n[1] https://example.com/widgets-2026' },
]);
const haiku = () =>
  new ChatOpenAI({ model: 'anthropic/claude-haiku-4.5', apiKey: process.env.OPENROUTER_API_KEY!, configuration: { baseURL: 'https://openrouter.ai/api/v1' } });
const adapter = live
  ? new DeepAgentsAdapter({ models: { 'claude-sonnet': { model: haiku(), contextWindow: 200_000 }, 'claude-haiku': { model: haiku(), contextWindow: 200_000 } } })
  : new DeepAgentsAdapter({ model: new ScriptedChatModel(script), onNotice: () => {} });

// The host: the handlers the crew and its members name, and the researcher's tool.
const handlers = new HandlerRegistry()
  .hook('audit-log', (event) => console.log(`  [audit] ${event.name} ${event.from ?? ''}${event.to ? ` -> ${event.to}` : ''}${event.tool ?? ''} (${event.verdict})`))
  .guard('redact-pii', () => 'allow');

const crew = await createCrew(join(ROOT, 'examples/research-crew/crew.yaml'), {
  adapter,
  handlers,
  registry: new DirectoryRegistry(join(ROOT, 'registry'), { defaultRegistry: 'crewcompose' }),
  memberTools: { researcher: { search_web: (args) => `1. Widget prices 2026 - https://example.com/widgets-2026 (query: ${String(args.q)})` } },
});

const question = 'How did widget prices change in 2026?';
console.log(`> ${question}`);
const result = await crew.run(question, { onEvent: (e) => e.type === 'message' && console.log(`  [message] ${e.message.from} -> ${e.message.to}`) });
console.log(result.text);
await crew.close();
