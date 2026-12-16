import type { Decision } from '../policy.ts';
import type { Subject } from '../policy.ts';
import { CommandDeniedError, sleep } from './command.ts';
import { render, renderText, test, type Scope } from './template.ts';
import type { GateSpec, InstanceRecord, RecordedDecision, RouteSpec, StageSpec, StepSpec, WorkflowLimits, WorkflowSpec } from './types.ts';

/** Where a step runs: its instance, and the stage or gate it belongs to. */
export interface StepContext {
  record: InstanceRecord;
  workflow: WorkflowSpec;
  stage?: string;
  gate?: string;
  signal: AbortSignal;
}

/** What the pipeline needs from the crew runtime. */
export interface PipelineHost {
  limits: WorkflowLimits;
  /** Run one step (not a gate) and return its value. */
  runStep(step: StepSpec, scope: Scope, context: StepContext): Promise<unknown>;
  /** Ask the gate's deciders in order until one decides. */
  decide(gate: GateSpec, scope: Scope, context: StepContext & { visit: number }): Promise<RecordedDecision>;
  /** Checkpoint the instance. */
  save(record: InstanceRecord): Promise<void>;
  /** Append to the instance's event log. */
  log(record: InstanceRecord, type: string, fields?: Record<string, unknown>): Promise<void>;
  /** Run the crew's guards and hooks for an event. */
  evaluate(event: string, data: Record<string, unknown>, subject: Subject): Promise<Decision>;
  /** The instance has ended: release what it held. */
  release(record: InstanceRecord): Promise<void>;
}

/** The values an instance's templates and conditions read. */
export function instanceScope(record: InstanceRecord, params: Record<string, unknown>): Scope {
  const latest = Object.values(record.gates).sort((a, b) => a.at.localeCompare(b.at)).at(-1);
  return {
    ...record.bindings,
    input: record.input,
    params,
    trigger: record.trigger,
    key: record.key,
    instance: {
      workflow: record.workflow,
      key: record.key,
      status: record.status,
      started_at: record.startedAt,
      // While finally steps run: how the instance is ending, and why it failed.
      ...(record.cursor.phase === 'end' ? { ending: record.cursor.status, ...(record.cursor.error !== undefined ? { error: record.cursor.error } : {}) } : {}),
    },
    gates: record.gates,
    ...(latest ? { decision: latest } : {}),
  };
}

class InstanceFailure extends Error {}

/** Why an instance's signal aborts when it runs past its timeout: the instance fails, and its finally steps run. */
export class InstanceTimeout extends Error {}

/**
 * Drive one pipeline@1 instance from its checkpoint to its end: each stage in order (skipped
 * when its `when` does not hold), polled with `until`, retried with `retry`, then routed by
 * `on`; gates decided by their deciders; `finally` steps always. The record is checkpointed
 * after every stage and gate, so a crew that stops resumes the instance where it was.
 */
export async function runPipeline(record: InstanceRecord, workflow: WorkflowSpec, params: Record<string, unknown>, host: PipelineHost, signal: AbortSignal): Promise<InstanceRecord> {
  const stageIndex = (id: string) => workflow.stages.findIndex((s) => s.id === id);
  const end = (status: 'done' | 'failed', error?: string) => {
    record.cursor = { phase: 'end', status, ...(error !== undefined ? { error } : {}) };
  };
  const take = (route: RouteSpec, from: number, routeKey: string): void => {
    if (route.goto !== undefined) {
      const count = (record.routes[routeKey] ?? 0) + 1;
      record.routes[routeKey] = count;
      if (route.max !== undefined && count > route.max) throw new InstanceFailure(`${routeKey} went to "${route.goto}" ${route.max} times already (max ${route.max})`);
      record.cursor = { phase: 'stage', stage: stageIndex(route.goto) };
    } else if (route.gate !== undefined) {
      const visit = (record.visits[route.gate] ?? 0) + 1;
      record.visits[route.gate] = visit;
      record.cursor = { phase: 'gate', gate: route.gate, stage: from, visit };
    } else if (route.fail !== undefined) {
      end('failed', renderText(route.fail, instanceScope(record, params)));
    } else end('done');
  };

  // The crew stopping halts the instance where it is (it resumes on the next start); a timeout fails it.
  const halted = () => signal.aborted && !(signal.reason instanceof InstanceTimeout);
  const timedOut = () => {
    if (signal.aborted) throw new InstanceFailure((signal.reason as Error).message);
  };
  try {
    while (record.cursor.phase !== 'end') {
      if (halted()) return record;
      timedOut();
      const cursor = record.cursor;

      if (cursor.phase === 'gate') {
        const gate = workflow.gates[cursor.gate]!;
        const raisedBy = workflow.stages[cursor.stage];
        const context: StepContext & { visit: number } = { record, workflow, gate: gate.name, signal, visit: cursor.visit, ...(raisedBy ? { stage: raisedBy.id } : {}) };
        let decision: RecordedDecision;
        if (cursor.decided) {
          decision = record.gates[gate.name]!;
        } else {
          decision = await host.decide(gate, instanceScope(record, params), context);
          if (halted()) return record;
          timedOut();
          record.gates[gate.name] = decision;
          await host.log(record, 'gate', { gate: gate.name, verdict: decision.verdict, by: decision.by, ...(decision.reason ? { reason: decision.reason } : {}) });
          const checked = await host.evaluate('on_gate', { key: record.key, gate: gate.name, decision }, { workflow: workflow.name, gate: gate.name, ...(raisedBy ? { stage: raisedBy.id } : {}) });
          if (checked.verdict === 'deny') throw new InstanceFailure(`the decision on gate "${gate.name}" was refused: ${checked.reason ?? 'denied'}`);
          if (raisedBy?.kind === 'gate' && raisedBy.as) record.bindings[raisedBy.as] = decision;
          record.cursor = { ...cursor, decided: true };
          await host.save(record);
        }
        if (decision.verdict !== 'deny' && gate.then) {
          const thenKey = `${gate.name}#${cursor.visit}`;
          if (Object.hasOwn(record.thenDone, thenKey)) {
            if (gate.then.as) record.bindings[gate.then.as] = record.thenDone[thenKey];
          } else {
            const value = await host.runStep(gate.then, instanceScope(record, params), { record, workflow, gate: gate.name, signal });
            record.thenDone[thenKey] = value;
            if (gate.then.as) record.bindings[gate.then.as] = value;
            await host.save(record);
          }
        }
        const route = gate.on[decision.verdict];
        if (route) take(route, cursor.stage, `gate ${gate.name} on ${decision.verdict}`);
        else if (decision.verdict === 'deny') end('failed', `gate "${gate.name}" denied${decision.reason ? `: ${decision.reason}` : ''}`);
        else record.cursor = { phase: 'stage', stage: cursor.stage + 1 };
        await host.save(record);
        continue;
      }

      const stage = workflow.stages[cursor.stage];
      if (!stage) {
        end('done');
        break;
      }
      const scope = instanceScope(record, params);
      if (stage.when && !test(stage.when, scope)) {
        await host.log(record, 'stage_skipped', { stage: stage.id });
        record.cursor = { phase: 'stage', stage: cursor.stage + 1 };
        await host.save(record);
        continue;
      }
      if (stage.kind === 'gate') {
        const visit = (record.visits[stage.target] ?? 0) + 1;
        record.visits[stage.target] = visit;
        record.cursor = { phase: 'gate', gate: stage.target, stage: cursor.stage, visit };
        await host.save(record);
        continue;
      }

      const subject = { workflow: workflow.name, stage: stage.id };
      const start = await host.evaluate('on_stage_start', { key: record.key, stage: stage.id, run: record.runs }, subject);
      if (start.verdict === 'deny') throw new InstanceFailure(`stage "${stage.id}" was refused: ${start.reason ?? 'denied'}`);
      await host.log(record, 'stage_start', { stage: stage.id, do: `${stage.kind}:${stage.target}` });
      const started = Date.now();
      await runStage(stage, record, workflow, params, host, signal);
      if (halted()) return record;
      timedOut();
      await host.log(record, 'stage_end', { stage: stage.id, ms: Date.now() - started, ...(stage.as ? { value: summarise(record.bindings[stage.as]) } : {}) });
      await host.evaluate('on_stage_end', { key: record.key, stage: stage.id, ...(stage.as ? { value: record.bindings[stage.as] } : {}) }, subject);

      const after = instanceScope(record, params);
      const index = stage.on.findIndex((route) => !route.when || test(route.when, after));
      if (index >= 0) take(stage.on[index]!, cursor.stage, `stage ${stage.id} route ${index}`);
      else record.cursor = { phase: 'stage', stage: cursor.stage + 1 };
      await host.save(record);
    }
  } catch (error) {
    if (halted()) return record;
    end('failed', signal.aborted ? (signal.reason as Error).message : (error as Error).message);
    await host.log(record, 'error', { message: (error as Error).message });
  }

  // The end: finally steps (each failure recorded, the rest still run), the output, the record.
  const ending = record.cursor as Extract<InstanceRecord['cursor'], { phase: 'end' }>;
  for (const step of workflow.finally) {
    const scope = instanceScope(record, params);
    if (step.when && !test(step.when, scope)) continue;
    try {
      const value = await host.runStep(step, scope, { record, workflow, stage: 'finally', signal: AbortSignal.timeout(10 * 60_000) });
      if (step.as) record.bindings[step.as] = value;
    } catch (error) {
      await host.log(record, 'finally_failed', { do: `${step.kind}:${step.target}`, message: (error as Error).message });
    }
  }
  if (ending.status === 'done' && workflow.output !== undefined) {
    try {
      record.output = render(workflow.output, instanceScope(record, params));
    } catch (error) {
      ending.status = 'failed';
      ending.error = `output: ${(error as Error).message}`;
    }
  }
  record.status = ending.status;
  if (ending.error !== undefined) record.error = ending.error;
  record.endedAt = new Date().toISOString();
  await host.save(record);
  await host.log(record, 'workflow_end', { status: record.status, ...(record.error ? { error: record.error } : {}) });
  await host.evaluate('on_workflow_end', { key: record.key, status: record.status, ...(record.error ? { error: record.error } : {}), output: record.output }, { workflow: workflow.name });
  await host.release(record);
  return record;
}

/** One stage: its step with retries and a timeout, then its `until` polling. Binds the values. */
async function runStage(stage: StageSpec, record: InstanceRecord, workflow: WorkflowSpec, params: Record<string, unknown>, host: PipelineHost, outer: AbortSignal): Promise<void> {
  const attempts = 1 + (stage.retry?.max ?? 0);
  for (let attempt = 1; ; attempt++) {
    record.runs += 1;
    if (record.runs > host.limits.maxStageRuns) throw new InstanceFailure(`ran ${host.limits.maxStageRuns} stages, the limit (limits.max_stage_runs)`);
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    outer.addEventListener('abort', onAbort, { once: true });
    const timer = stage.timeoutMs !== undefined ? setTimeout(() => controller.abort(), stage.timeoutMs) : undefined;
    const signal = controller.signal;
    const context: StepContext = { record, workflow, stage: stage.id, signal };
    try {
      const value = await host.runStep(stage, instanceScope(record, params), context);
      if (stage.as) record.bindings[stage.as] = value;
      if (stage.until) {
        const until = stage.until;
        const deadline = until.timeoutMs !== undefined ? Date.now() + until.timeoutMs : Number.POSITIVE_INFINITY;
        while (!test(until.when, instanceScope(record, params))) {
          if (Date.now() >= deadline) throw new InstanceFailure(`stage "${stage.id}": the until condition did not hold within its timeout`);
          await sleep(until.everyMs, signal);
          const polled = await host.runStep(until.step, instanceScope(record, params), context);
          const name = until.step.as ?? stage.as;
          if (name) record.bindings[name] = polled;
          await host.save(record);
        }
      }
      return;
    } catch (error) {
      if (outer.aborted) return;
      const message = signal.aborted && !outer.aborted ? `stage "${stage.id}" timed out` : (error as Error).message;
      if (error instanceof CommandDeniedError || error instanceof InstanceFailure || attempt >= attempts) throw new InstanceFailure(message);
      await host.log(record, 'stage_retry', { stage: stage.id, attempt, message });
      await sleep(stage.retry?.everyMs ?? 0, outer);
    } finally {
      if (timer) clearTimeout(timer);
      outer.removeEventListener('abort', onAbort);
    }
  }
}

/** A short form of a value for the event log. */
export function summarise(value: unknown): unknown {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text === undefined) return value;
  return text.length > 400 ? `${text.slice(0, 400)}…` : value;
}
