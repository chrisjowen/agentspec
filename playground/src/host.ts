import { readFileSync } from 'node:fs';
import { HandlerRegistry, type HandlerOptions, type PolicyEvent, type ResolvedAgent, type ToolImplementation } from '@agentspec/adapter';
import { parseHandlerCatalog, parseYaml } from 'agentspec';

const PII = /[\w.+-]+@[\w-]+\.[\w.-]+|\+?\d[\d\s().-]{7,}\d/;

/** The text of an event a PII guard looks at: a message, a turn's input, a response or a tool's arguments. */
function textOf(event: PolicyEvent): string {
  const data = event.data;
  const message = data.message as { content?: unknown } | undefined;
  const parts = [message?.content, data.input, data.response, data.args === undefined ? undefined : JSON.stringify(data.args)];
  return parts.filter((p) => typeof p === 'string').join('\n');
}

/**
 * The handlers the playground registers: the repository's sample catalogue
 * (`examples/handlers.yaml`), so files validate exactly as the examples do.
 * `costOf` gives a session's spend for `cost-budget`.
 */
export function playgroundHandlers(catalogPath: string, costOf: () => number): HandlerRegistry {
  const { catalog } = parseHandlerCatalog(parseYaml(readFileSync(catalogPath, 'utf8')).value);
  const info = (name: string): HandlerOptions => {
    const entry = catalog?.[name];
    const options: HandlerOptions = {};
    if (entry?.description !== undefined) options.description = entry.description;
    if (typeof entry?.schema === 'object' && entry.schema !== null) options.schema = entry.schema as Record<string, unknown>;
    return options;
  };
  return new HandlerRegistry()
    .hook('audit-log', () => {}, info('audit-log'))
    .guard('cost-budget', (_event, config) => (costOf() >= Number(config.max_usd) ? { verdict: 'deny', reason: `the session has spent its ${String(config.max_usd)} USD` } : 'allow'), info('cost-budget'))
    .guard('ask-on', () => ({ verdict: 'ask', reason: 'this needs a human to approve it' }), info('ask-on'))
    .guard('deny-on', () => ({ verdict: 'deny', reason: 'denied by deny-on' }), info('deny-on'))
    .guard('redact-pii', (event) => (PII.test(textOf(event)) ? { verdict: 'deny', reason: 'it contains an email address or phone number' } : 'allow'), info('redact-pii'))
    .hook('redact-pii', () => {}, info('redact-pii'));
}

/** Canned results for the presets' tools, so the examples behave the same on every run. */
const FAKES: Record<string, ToolImplementation> = {
  lookup_order: (args) => ({ order_id: args.order_id, status: 'delivered', shipped_on: '2026-12-02', delivered_on: '2026-12-05', items: ['Trail jacket (M)'], total: '129.00 USD' }),
  refund_order: (args, context) => ({ refunded: true, order_id: args.order_id, amount: '129.00 USD', store: context.params.store ?? 'the shop', arrives_in: '3–5 working days' }),
  search_web: (args) => ({
    note: "Sample results from the playground's stand-in search, not the live web. Use them as this demo's sources.",
    results: [
      { title: `${String(args.q)}: the year in review`, url: 'https://example.com/review-2026', snippet: 'Prices fell about 8% over the year as component costs dropped and two new makers entered the market.' },
      { title: `What drove ${String(args.q)}`, url: 'https://example.org/analysis', snippet: 'Analysts credit cheaper parts (down 12%) and longer supply contracts; premium models held their prices.' },
      { title: 'Market data, Q4 update', url: 'https://example.net/q4', snippet: 'Average selling price 41.20 USD in Q4, against 44.80 USD a year earlier.' },
    ],
  }),
};

/** Every function tool the agent (and its sub-agents) declares. */
function functionTools(agent: ResolvedAgent, out: Map<string, string>): Map<string, string> {
  for (const tool of agent.tools) {
    if (tool.kind === 'function') out.set(tool.name, tool.description);
    if (tool.kind === 'agent') functionTools(tool.agent, out);
  }
  return out;
}

/**
 * Implementations for every function tool the agents declare: the presets' fakes, and a
 * labelled mock for any tool a visitor invents. Nothing touches the network or the disk.
 */
export function playgroundTools(agents: ResolvedAgent[]): Record<string, ToolImplementation> {
  const names = new Map<string, string>();
  for (const agent of agents) functionTools(agent, names);
  const tools: Record<string, ToolImplementation> = {};
  for (const name of names.keys()) {
    tools[name] =
      FAKES[name] ??
      ((args) => ({ mock: true, tool: name, args, note: 'The playground has no real implementation of this tool; this is a stand-in result.' }));
  }
  return tools;
}
