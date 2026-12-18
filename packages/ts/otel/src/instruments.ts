import type { Attributes, Counter, Histogram, Meter } from '@opentelemetry/api';

/**
 * The metrics every recorder writes. The two `gen_ai.client.*` histograms are the GenAI
 * semantic conventions'; the `agentspec.*` ones cover what those conventions do not.
 */
export interface Instruments {
  /** gen_ai.client.token.usage: tokens per model call, by `gen_ai.token.type` (input, output). */
  tokenUsage: Histogram;
  /** gen_ai.client.operation.duration: seconds per model call. */
  operationDuration: Histogram;
  /** agentspec.turn.duration: seconds per turn, guards and tool calls included. */
  turnDuration: Histogram;
  /** agentspec.tool.duration: seconds per tool call. */
  toolDuration: Histogram;
  /** agentspec.guard.checks: guard verdicts, by handler, event and verdict. */
  guardChecks: Counter;
  /** agentspec.guard.denials: events a guard denied (or that failed and so denied), by handler and event. */
  guardDenials: Counter;
  /** agentspec.cost: model spend the harness reported, in USD. */
  cost: Counter;
  /** agentspec.sessions: sessions and crew runs started. */
  sessions: Counter;
}

/** Create the instruments on `meter`. */
export function instruments(meter: Meter): Instruments {
  const seconds = { unit: 's' } as const;
  return {
    tokenUsage: meter.createHistogram('gen_ai.client.token.usage', { unit: '{token}', description: 'Tokens used per model call.' }),
    operationDuration: meter.createHistogram('gen_ai.client.operation.duration', { ...seconds, description: 'Duration of a model call.' }),
    turnDuration: meter.createHistogram('agentspec.turn.duration', { ...seconds, description: 'Duration of an agent turn.' }),
    toolDuration: meter.createHistogram('agentspec.tool.duration', { ...seconds, description: 'Duration of a tool call.' }),
    guardChecks: meter.createCounter('agentspec.guard.checks', { unit: '{check}', description: 'Guard verdicts.' }),
    guardDenials: meter.createCounter('agentspec.guard.denials', { unit: '{denial}', description: 'Events a guard denied.' }),
    cost: meter.createCounter('agentspec.cost', { unit: 'USD', description: 'Model spend reported by the harness.' }),
    sessions: meter.createCounter('agentspec.sessions', { unit: '{session}', description: 'Sessions and crew runs started.' }),
  };
}

/** Drop undefined values, so attributes can be written as one literal. */
export function attrs(values: Record<string, string | number | boolean | string[] | undefined>): Attributes {
  const result: Attributes = {};
  for (const [key, value] of Object.entries(values)) if (value !== undefined) result[key] = value;
  return result;
}
