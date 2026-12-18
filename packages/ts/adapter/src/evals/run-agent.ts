import type { HarnessAdapter, ToolImplementation } from '../adapter.ts';
import type { HandlerRegistry } from '../handlers.ts';
import { createAgent, type TurnResult } from '../runtime.ts';
import type { FunctionToolSpec, ResolvedAgent } from '../types.ts';
import { HumanScript, isLive, toolDouble } from './doubles.ts';
import { Recorder } from './record.ts';
import type { AttemptOutcome, EvalCase, EvalHost, Fixtures, Usage } from './types.ts';

/** The agent with the case's model preferences (EVALS_SPEC.md §5), and with doubled MCP servers' tools bound as functions instead of the servers. */
export function evalDefinition(agent: ResolvedAgent, c: EvalCase): ResolvedAgent {
  const doubledServers = c.fixtures.mcp ?? {};
  const mcpTools: FunctionToolSpec[] = Object.entries(doubledServers).flatMap(([server, tools]) =>
    Object.keys(tools).map((name) => ({ kind: 'function' as const, name, mcp: server, description: `${name} (MCP server ${server}, doubled)`, parameters: { type: 'object' }, source: `/mcp/${server}`, part: `mcp.${server}` })),
  );
  const model = c.model ? { ...agent.model, prefer: c.model.prefer ?? agent.model?.prefer ?? [], ...(c.model.reasoning ? { reasoning: c.model.reasoning } : {}) } : agent.model;
  return {
    ...agent,
    ...(model ? { model } : {}),
    mcp: agent.mcp.filter((server) => !Object.hasOwn(doubledServers, server.name)),
    tools: [...agent.tools, ...mcpTools],
  };
}

/**
 * A double for every tool the agent (and its sub-agents) can call, unless the case opts in to the
 * real one with `live: true`. A tool with no double fails when called: an eval never reaches a real tool by default.
 */
export function toolDoubles(agent: ResolvedAgent, fixtures: Fixtures, doubles: Record<string, ToolImplementation> = {}): Record<string, ToolImplementation> {
  for (const tool of agent.tools) {
    const double = tool.kind === 'function' && tool.mcp !== undefined ? fixtures.mcp?.[tool.mcp]?.[tool.name] : fixtures.tools?.[tool.name];
    if (isLive(double)) {
      if (tool.kind === 'agent') toolDoubles(tool.agent, fixtures, doubles);
      continue;
    }
    doubles[tool.name] ??= toolDouble(tool.name, double);
  }
  return doubles;
}

/** The final response as a typed output: the text parsed as JSON (a fenced ```json block too), when it parses. */
export function outputOf(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/.exec(text.trim());
  try {
    return JSON.parse(fenced ? fenced[1]! : text.trim());
  } catch {
    return undefined;
  }
}

export function zeroUsage(): Usage {
  return { cost_usd: 0, input_tokens: 0, output_tokens: 0 };
}

/** Whether a run stopped because a limit was reached (crew/v1 `CrewLimitError`, and any other `…LimitError`). */
export function isLimitError(error: unknown): boolean {
  return error instanceof Error && /LimitError$/.test(error.name);
}

/** Run one attempt of an agent case: one session, the case's turns in order (EVALS_SPEC.md §4). */
export async function runAgentAttempt(agent: ResolvedAgent, c: EvalCase, host: EvalHost, handlers: HandlerRegistry, adapter: HarnessAdapter): Promise<AttemptOutcome> {
  const definition = evalDefinition(agent, c);
  const recorder = new Recorder();
  const human = new HumanScript(c.fixtures.human);
  const usage = zeroUsage();
  const turns: Record<string, unknown>[] = [];
  const outcome = (fields: { status: string; text?: string; error?: unknown; used?: string }): AttemptOutcome => {
    const error = fields.error instanceof Error ? `${fields.error.name}: ${fields.error.message}` : undefined;
    const model = { ...(definition.model?.prefer ? { requested: definition.model.prefer } : {}), ...(fields.used !== undefined ? { used: fields.used } : {}) };
    const output = outputOf(fields.text);
    return {
      result: {
        status: fields.status,
        ...(fields.text !== undefined ? { text: fields.text } : {}),
        ...(output !== undefined ? { output } : {}),
        turns,
        tool_calls: recorder.toolCalls,
        usage,
        model,
        ...(error !== undefined ? { error } : {}),
      },
      transcript: recorder.transcript,
      toolCalls: recorder.toolCalls,
      usage,
      turns: turns.length,
      model,
      limitStopped: isLimitError(fields.error),
      ...(error !== undefined ? { error } : {}),
    };
  };

  let last: TurnResult | undefined;
  let used: string | undefined;
  try {
    const bound = await createAgent(definition, {
      adapter,
      handlers,
      tools: host.tools,
      doubles: toolDoubles(definition, c.fixtures),
      approve: human.approve,
      secrets: (name) => c.fixtures.secrets?.[name] ?? host.secrets?.(name),
      extensions: host.extensions,
      ignoreExtensions: host.ignoreExtensions,
      observe: recorder.observe,
      remote: host.remote,
    });
    const session = await bound.startSession({ params: c.params });
    try {
      for (const input of Array.isArray(c.input) ? c.input : [c.input]) {
        recorder.turn(input);
        last = await session.turn(String(input));
        if (last.status === 'ok') {
          usage.cost_usd += last.costUsd ?? 0;
          usage.input_tokens += last.usage?.inputTokens ?? 0;
          usage.output_tokens += last.usage?.outputTokens ?? 0;
          used = last.usage?.model ?? used;
        }
        const turn = { input, status: last.status, ...(last.status === 'ok' ? { text: last.text } : { reason: last.reason }) };
        turns.push(turn);
        recorder.response({ status: last.status, ...(last.status === 'ok' ? { text: last.text } : { reason: last.reason }) });
        if (last.ended) break;
      }
    } finally {
      await session.close();
    }
  } catch (error) {
    recorder.note('error', { message: (error as Error).message ?? String(error) });
    return outcome({ status: 'error', error, ...(used !== undefined ? { used } : {}) });
  }
  return outcome({ status: last?.status ?? 'ok', ...(last?.status === 'ok' ? { text: last.text } : {}), ...(used !== undefined ? { used } : {}) });
}
