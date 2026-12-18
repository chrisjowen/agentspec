/**
 * Runs the repository's support-desk agent (examples/support-desk/config.yaml) on the Pi coding agent.
 *
 *   node --conditions=crewcompose-source examples/support-desk.ts          # offline: a scripted fake model
 *   node --conditions=crewcompose-source examples/support-desk.ts --live   # a real model through OpenRouter
 *
 * --live reads OPENROUTER_API_KEY, e.g. `wh-vault run --only OPENROUTER_API_KEY -- node ... --live`.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgent, HandlerRegistry } from '@crewcompose/adapter';
import { ScriptedModel } from '@crewcompose/adapter/conformance';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { DirectoryRegistry } from 'crewcompose';
import { PiAdapter } from '../src/index.ts';
import { scriptedPiAdapter } from '../src/testing.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const live = process.argv.includes('--live');

// The model: a script that plays both turns offline, or a real one.
const script = new ScriptedModel();
script.push([
  { tool_calls: [{ name: 'lookup_order', args: { order_id: 'A-1001' } }] },
  { text: 'Order A-1001 shipped on 2 December and arrives tomorrow.' },
  { tool_calls: [{ name: 'refund_order', args: { order_id: 'A-1001', reason: 'arrived damaged' } }] },
  { text: "Sorry about that! I've refunded order A-1001; it takes three to five working days." },
]);
const adapter = live
  ? new PiAdapter({
      models: { 'claude-haiku': { model: { provider: 'openrouter', id: 'anthropic/claude-haiku-4.5' }, contextWindow: 200_000 } },
      modelRuntime: async () => {
        const runtime = await ModelRuntime.create({ modelsPath: null });
        await runtime.setRuntimeApiKey('openrouter', process.env.OPENROUTER_API_KEY!);
        return runtime;
      },
    })
  : scriptedPiAdapter(script);

// The host: the handlers and tools the agent file names.
const handlers = new HandlerRegistry()
  .hook('audit-log', (event, config) => console.log(`  [audit ${String(config.level ?? 'info')}] ${event.name} ${event.tool} (${event.verdict})`), {
    schema: { type: 'object', properties: { level: { enum: ['debug', 'info', 'warn'] } }, additionalProperties: false },
  })
  .guard('ask-on', () => ({ verdict: 'ask', reason: 'refunds need a human' }));

const agent = await createAgent(join(ROOT, 'examples/support-desk/config.yaml'), {
  adapter,
  handlers,
  registry: new DirectoryRegistry(join(ROOT, 'registry'), { defaultRegistry: 'crewcompose' }),
  tools: {
    lookup_order: (args) => ({ order_id: args.order_id, status: 'shipped', shipped_on: '2026-12-02', arrives: 'tomorrow' }),
    refund_order: (args, context) => `refunded ${String(args.order_id)} at ${String(context.params.store)}`,
  },
  approve: ({ event }) => {
    console.log(`  [approve] ${event.tool} ${JSON.stringify(event.data.args)}: yes`);
    return true;
  },
});

const session = await agent.startSession();
for (const question of ['Where is my order A-1001?', 'It arrived damaged. Can I get a refund?']) {
  console.log(`> ${question}`);
  const result = await session.turn(question);
  console.log(result.status === 'ok' ? result.text : `[${result.status}] ${result.reason}`);
}
await session.close();
