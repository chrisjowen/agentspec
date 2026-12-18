import { createHash } from 'node:crypto';
import type { InstrumentedTarget, PolicyObserver, TokenUsage } from '@crewcompose/adapter';
import { serializeLock } from 'crewcompose';
import type { Evaluator, RunRecord, RunVersions, Score } from './types.ts';

/** An `mlops` block, with its defaults. */
export interface MlopsSettings {
  exporter: string;
  experiment: string;
  runName?: string;
  tags: Record<string, string>;
  params: boolean;
  captureContent: boolean;
  evaluators: string[];
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const sha256 = (text: string) => `sha256-${createHash('sha256').update(text, 'utf8').digest('hex')}`;
const text = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value));

/** The settings an `mlops` block gives, or undefined when the target has none. */
export function mlopsSettings(target: InstrumentedTarget): MlopsSettings | undefined {
  const block = target.blocks.mlops;
  if (!isObject(block)) return undefined;
  const tags: Record<string, string> = {};
  if (isObject(block.tags)) for (const [key, value] of Object.entries(block.tags)) tags[key] = String(value);
  return {
    exporter: String(block.exporter),
    experiment: typeof block.experiment === 'string' ? block.experiment : target.name,
    ...(typeof block.run_name === 'string' ? { runName: block.run_name } : {}),
    tags,
    params: block.params !== false,
    captureContent: block.capture_content === true,
    evaluators: Array.isArray(block.evaluators) ? block.evaluators.map(String) : [],
  };
}

/** Which prompt and model versions the target's runs come from: content hashes of its prompt and lock. */
export function versionsOf(target: InstrumentedTarget): Omit<RunVersions, 'model'> & { model: Omit<RunVersions['model'], 'used'> } {
  const agent = target.agent;
  const ref = agent?.promptRef;
  const integrity = ref !== undefined ? target.lock?.references[ref]?.integrity : undefined;
  return {
    ...(target.version !== undefined ? { agent: target.version } : {}),
    prompt: { sha256: sha256(agent?.prompt ?? ''), ...(ref !== undefined ? { ref } : {}), ...(integrity !== undefined ? { integrity } : {}) },
    ...(target.lock ? { lock: sha256(serializeLock(target.lock)) } : {}),
    model: { ...(agent?.model?.prefer ? { prefer: agent.model.prefer } : {}), ...(agent?.model?.reasoning ? { reasoning: agent.model.reasoning } : {}) },
  };
}

/** Score a run with each evaluator; one that throws is reported and skipped. */
export async function evaluate(run: RunRecord, evaluators: [string, Evaluator][], onError: (error: unknown) => void): Promise<Score[]> {
  const scores: Score[] = [];
  for (const [name, evaluator] of evaluators) {
    try {
      const result = await evaluator(run);
      if (typeof result === 'number') scores.push({ name, value: result });
      else scores.push(...(Array.isArray(result) ? result : [result]));
    } catch (error) {
      onError(new Error(`evaluator "${name}" failed on run ${run.id}: ${(error as Error)?.message ?? String(error)}`));
    }
  }
  return scores;
}

/**
 * The observer that turns one agent's sessions into run records: it counts turns, tool calls,
 * tokens, cost and denials, and hands each finished run to `finish`. A record always holds the
 * first input and last output, for evaluators; the instrumentation drops them before export
 * unless the block captures content.
 */
export function tracker(target: InstrumentedTarget, settings: MlopsSettings, finish: (run: RunRecord) => void): PolicyObserver {
  const versions = versionsOf(target);
  const open = new Map<string, RunRecord>();
  return (trace) => {
    const { event: e, decision } = trace;
    const id = e.session.id;
    const data = e.data;
    if (e.name === 'on_session_start' || e.name === 'on_crew_start') {
      const run: RunRecord = {
        id,
        name: settings.runName ?? `${target.name}-${id.replace(/[^A-Za-z0-9]/g, '').slice(0, 8)}`,
        agent: target.name,
        experiment: settings.experiment,
        ...(e.session.parent ? { parent: e.session.parent.id } : {}),
        startedAt: Date.now(),
        endedAt: Date.now(),
        status: 'finished',
        params: settings.params ? structuredClone(e.session.params) : {},
        tags: { ...settings.tags },
        versions: { ...versions, model: { ...versions.model, used: [] } },
        metrics: { turns: 0, tool_calls: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0, guard_denials: 0, duration_s: 0 },
        scores: [],
      };
      if (decision.verdict === 'deny') {
        run.status = 'denied';
        run.metrics.guard_denials = 1;
        finish(run);
      } else open.set(id, run);
      return;
    }
    const run = open.get(id);
    if (!run) return;
    if (decision.verdict === 'deny') run.metrics.guard_denials += 1;
    switch (e.name) {
      case 'before_turn':
        if (decision.verdict === 'allow') run.metrics.turns += 1;
        if (run.input === undefined && data.input !== undefined) run.input = text(data.input);
        break;
      case 'before_tool_call':
        if (decision.verdict === 'allow') run.metrics.tool_calls += 1;
        break;
      case 'after_turn': {
        const usage = data.usage as TokenUsage | undefined;
        run.metrics.input_tokens += usage?.inputTokens ?? 0;
        run.metrics.output_tokens += usage?.outputTokens ?? 0;
        if (typeof data.costUsd === 'number') run.metrics.cost_usd += data.costUsd;
        if (usage?.model !== undefined && !run.versions.model.used.includes(usage.model)) run.versions.model.used.push(usage.model);
        if (data.response !== undefined) run.output = text(data.response);
        break;
      }
      case 'on_session_end':
      case 'on_crew_end':
        run.endedAt = Date.now();
        run.metrics.duration_s = (run.endedAt - run.startedAt) / 1000;
        run.status = data.status === 'failed' ? 'failed' : data.reason === 'denied' ? 'denied' : 'finished';
        if (typeof data.text === 'string') run.output = data.text;
        open.delete(id);
        finish(run);
        break;
    }
  };
}
