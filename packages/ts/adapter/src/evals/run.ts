import type { HarnessAdapter } from '../adapter.ts';
import { ScriptedModel, type ScriptStep } from '../conformance/scripted.ts';
import { loadCrew } from '../crew/load.ts';
import type { ResolvedCrew } from '../crew/types.ts';
import { HandlerRegistry } from '../handlers.ts';
import { loadAgent } from '../load.ts';
import type { ResolvedAgent } from '../types.ts';
import { loadCrewV2 } from '../workflow/load.ts';
import type { ResolvedCrewV2 } from '../workflow/types.ts';
import { check, exceededLimits } from './expect.ts';
import { runAgentAttempt } from './run-agent.ts';
import { runCrewAttempt, runWorkflowAttempt } from './run-crew.ts';
import { EvalInputError, loadEvalPlan, type EvalPlan } from './suite.ts';
import type { AttemptOutcome, AttemptReport, CaseReport, EvalCase, EvalHost, EvalReport } from './types.ts';

export interface RunEvalsOptions {
  host: EvalHost;
  /** Run only these cases, by id. */
  cases?: string[] | undefined;
  /** Attempts per case, over every case's own `repeat`. */
  repeat?: number | undefined;
  /** Model preferences for every case, over the cases' own. */
  model?: string[] | undefined;
  /** Called after each case, for progress output. */
  onCase?: ((report: CaseReport) => void) | undefined;
  /** How long a `judge` expectation waits for its handler before failing it, over the host's. */
  judgeTimeoutMs?: number | undefined;
}

/** The harness for one attempt: a fixed adapter, or one built around a fresh scripted model loaded with the case's script. */
function harnessFor(host: EvalHost, script: ScriptStep[]): HarnessAdapter {
  if (typeof host.adapter !== 'function') return host.adapter;
  const model = new ScriptedModel();
  model.push(script);
  return host.adapter(model);
}

type Subject = { spec: 'agent/v1'; agent: ResolvedAgent } | { spec: 'crew/v1'; crew: ResolvedCrew } | { spec: 'crew/v2'; crew: ResolvedCrewV2 };

async function loadSubject(plan: EvalPlan, host: EvalHost, handlers: HandlerRegistry): Promise<Subject> {
  const options = { registry: host.registry, handlers: handlers.catalog() };
  try {
    if (plan.subject.spec === 'crew/v1') return { spec: 'crew/v1', crew: await loadCrew(plan.path, options) };
    if (plan.subject.spec === 'crew/v2') return { spec: 'crew/v2', crew: await loadCrewV2(plan.path, options) };
    return { spec: 'agent/v1', agent: await loadAgent(plan.path, options) };
  } catch (error) {
    throw new EvalInputError(`${plan.subject.path} cannot be loaded: ${(error as Error).message}`);
  }
}

async function attempt(subject: Subject, c: EvalCase, host: EvalHost, handlers: HandlerRegistry, adapter: HarnessAdapter): Promise<AttemptOutcome> {
  if (subject.spec === 'crew/v1') return runCrewAttempt(subject.crew, c, host, handlers, adapter);
  if (subject.spec === 'crew/v2') return runWorkflowAttempt(subject.crew, c, host, handlers, adapter);
  return runAgentAttempt(subject.agent, c, host, handlers, adapter);
}

/**
 * Run a subject's eval suites (EVALS_SPEC.md): every case `repeat` times on the host's harness,
 * tools doubled, guards real, each expectation checked, every attempt reported.
 * Throws EvalInputError when the subject or a suite is invalid, before anything runs.
 */
export async function runEvals(path: string, options: RunEvalsOptions): Promise<EvalReport> {
  const started = Date.now();
  const host = options.host;
  const handlers = host.handlers ?? new HandlerRegistry();
  const plan = await loadEvalPlan(path, { registry: host.registry, handlers: handlers.catalog() });
  const unknown = (options.cases ?? []).filter((id) => !plan.cases.some((c) => c.id === id));
  if (unknown.length > 0) throw new EvalInputError(`no case ${unknown.map((id) => `"${id}"`).join(', ')} in ${path}'s eval suites`);
  const subject = await loadSubject(plan, host, handlers);

  let adapterId: string | undefined;
  const cases: CaseReport[] = [];
  for (const planned of plan.cases) {
    if (options.cases && !options.cases.includes(planned.id)) continue;
    const c: EvalCase = { ...planned, ...(options.model ? { model: { ...planned.model, prefer: options.model } } : {}) };
    const attempts: AttemptReport[] = [];
    for (let n = 1; n <= (options.repeat ?? c.repeat); n++) {
      const adapter = harnessFor(host, c.script);
      adapterId ??= adapter.id;
      const begun = Date.now();
      const outcome = await attempt(subject, c, host, handlers, adapter);
      const judgeTimeoutMs = options.judgeTimeoutMs ?? host.judgeTimeoutMs;
      const expectations = [];
      for (const [i, expectation] of c.expect.entries()) expectations.push(await check(expectation, i, { case: c, outcome, handlers, judgeTimeoutMs }));
      const exceeded = exceededLimits(c, outcome);
      attempts.push({
        attempt: n,
        passed: expectations.every((e) => e.passed) && exceeded.length === 0 && !outcome.limitStopped,
        ...(outcome.error !== undefined ? { error: outcome.error } : {}),
        duration_ms: Date.now() - begun,
        model: outcome.model,
        usage: outcome.usage,
        ...(c.limits ? { limits: { within: exceeded.length === 0 && !outcome.limitStopped, exceeded } } : {}),
        expectations,
        result: outcome.result,
        transcript: outcome.transcript,
      });
    }
    const observed = attempts.filter((a) => a.passed).length / attempts.length;
    const report: CaseReport = {
      suite: c.suite,
      id: c.id,
      ...(c.description !== undefined ? { description: c.description } : {}),
      passed: observed >= c.passRate,
      pass_rate: c.passRate,
      observed_rate: observed,
      attempts,
    };
    cases.push(report);
    options.onCase?.(report);
  }

  const all = cases.flatMap((c) => c.attempts);
  return {
    spec: 'eval-report/v1',
    subject: plan.subject,
    adapter: adapterId ?? (typeof host.adapter === 'function' ? 'scripted' : host.adapter.id),
    started_at: new Date(started).toISOString(),
    duration_ms: Date.now() - started,
    summary: {
      cases: cases.length,
      passed: cases.filter((c) => c.passed).length,
      failed: cases.filter((c) => !c.passed).length,
      attempts: all.length,
      cost_usd: all.reduce((sum, a) => sum + a.usage.cost_usd, 0),
      input_tokens: all.reduce((sum, a) => sum + a.usage.input_tokens, 0),
      output_tokens: all.reduce((sum, a) => sum + a.usage.output_tokens, 0),
    },
    cases,
  };
}
