import type { HandlerRegistry } from '../handlers.ts';
import { test, type Condition } from '../workflow/template.ts';
import type { AttemptOutcome, EvalCase, Expectation, ExpectationResult, ToolCallRecord } from './types.ts';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Whether two JSON values are equal (objects and lists compared as JSON). */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => jsonEqual(item, b[i]));
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]));
  }
  return false;
}

/** A call matches `{ name, mcp?, args? }` when the names agree and every given argument equals the call's. */
function callMatches(call: ToolCallRecord, want: Json): boolean {
  if (call.name !== want.name) return false;
  if (want.mcp !== undefined && call.mcp !== want.mcp) return false;
  if (isObject(want.args)) {
    for (const [key, value] of Object.entries(want.args)) if (!jsonEqual(call.args[key], value)) return false;
  }
  return true;
}

export interface ExpectContext {
  case: EvalCase;
  outcome: AttemptOutcome;
  handlers: HandlerRegistry;
  /** How long a `judge` expectation waits for its handler before failing it (EVALS_SPEC.md §6.4; default 60000ms). */
  judgeTimeoutMs?: number | undefined;
}

/** A `judge` expectation's default timeout (EVALS_SPEC.md §6.4), when the host sets none. */
export const DEFAULT_JUDGE_TIMEOUT_MS = 60_000;

const SUBJECT_FIELDS = ['tool', 'mcp', 'from', 'to', 'command', 'workflow', 'stage', 'gate'];

function compareText(text: string, spec: Json): string | undefined {
  const fold = spec.ignore_case === true ? (s: string) => s.toLowerCase() : (s: string) => s;
  const t = fold(text);
  const show = JSON.stringify(text.length > 200 ? `${text.slice(0, 200)}…` : text);
  if (typeof spec.equals === 'string') return t === fold(spec.equals) ? undefined : `text is ${show}, not ${JSON.stringify(spec.equals)}`;
  if (typeof spec.contains === 'string') return t.includes(fold(spec.contains)) ? undefined : `text ${show} does not contain ${JSON.stringify(spec.contains)}`;
  if (typeof spec.not_contains === 'string') return t.includes(fold(spec.not_contains)) ? `text ${show} contains ${JSON.stringify(spec.not_contains)}` : undefined;
  if (Array.isArray(spec.contains_any)) return spec.contains_any.some((s) => t.includes(fold(String(s)))) ? undefined : `text ${show} contains none of ${JSON.stringify(spec.contains_any)}`;
  if (Array.isArray(spec.contains_all)) {
    const missing = spec.contains_all.filter((s) => !t.includes(fold(String(s))));
    return missing.length === 0 ? undefined : `text ${show} lacks ${JSON.stringify(missing)}`;
  }
  if (typeof spec.matches === 'string') return new RegExp(spec.matches, spec.ignore_case === true ? 'iu' : 'u').test(text) ? undefined : `text ${show} does not match /${spec.matches}/`;
  return 'no comparison given';
}

/** Check one expectation against an attempt (EVALS_SPEC.md §6). A judge that fails or throws fails the expectation. */
export async function check(expectation: Expectation, index: number, context: ExpectContext): Promise<ExpectationResult> {
  const [kind] = Object.keys(expectation);
  const value = expectation[kind!];
  const outcome = context.outcome;
  const result = outcome.result;
  const done = (failure: string | undefined, extra: Partial<ExpectationResult> = {}): ExpectationResult => ({
    index,
    kind: kind!,
    passed: failure === undefined,
    ...(failure !== undefined ? { message: failure } : {}),
    ...extra,
  });
  const condition = (target: unknown, what: string) =>
    target === undefined ? done(`there is no ${what}`) : done(test(value as Condition, target) ? undefined : `${what} ${JSON.stringify(target)} does not satisfy ${JSON.stringify(value)}`);

  switch (kind) {
    case 'tool_called': {
      const want = value as Json;
      const calls = outcome.toolCalls.filter((c) => callMatches(c, want) && (want.verdict === undefined || c.verdict === want.verdict));
      const seen = outcome.toolCalls.map((c) => c.name).join(', ') || 'none';
      if (typeof want.count === 'number') return done(calls.length === want.count ? undefined : `${calls.length} matching calls of "${String(want.name)}", expected ${want.count} (calls: ${seen})`);
      return done(calls.length > 0 ? undefined : `no matching call of "${String(want.name)}" (calls: ${seen})`);
    }
    case 'tool_order': {
      const wants = (value as unknown[]).map((w) => (typeof w === 'string' ? { name: w } : (w as Json)));
      let at = 0;
      for (const call of outcome.toolCalls) if (at < wants.length && callMatches(call, wants[at]!)) at++;
      return done(at === wants.length ? undefined : `calls ${JSON.stringify(outcome.toolCalls.map((c) => c.name))} do not include ${JSON.stringify(wants.map((w) => w.name))} in order`);
    }
    case 'guard': {
      const want = value as Json;
      const events = outcome.transcript.filter((e) => e.type === 'event' && e.event === want.event && SUBJECT_FIELDS.every((f) => want[f] === undefined || e[f] === want[f]));
      const holds = events.some((e) => {
        const guards = (e.guards ?? []) as { handler: string; verdict: string }[];
        if (want.handler !== undefined) return guards.some((g) => g.handler === want.handler && g.verdict === want.verdict);
        return want.verdict === 'ask' ? e.asked === true : e.verdict === want.verdict;
      });
      const saw = events.map((e) => `${String(e.verdict)}${e.asked ? ' (asked)' : ''}`).join(', ');
      return done(holds ? undefined : events.length === 0 ? `no ${String(want.event)} event matched` : `${String(want.event)} verdicts were ${saw}, not ${String(want.verdict)}`);
    }
    case 'text':
      return done(typeof result.text === 'string' ? compareText(result.text, value as Json) : 'there is no response text');
    case 'output':
      return condition(result.output, 'output');
    case 'result':
      return condition(result, 'result');
    case 'votes':
      return condition(result.votes, 'vote');
    case 'bindings':
      return condition(result.bindings, 'binding');
    case 'outcome': {
      const want = value as Json;
      const wrong = ['status', 'decision'].filter((k) => want[k] !== undefined && result[k] !== want[k]);
      return done(wrong.length === 0 ? undefined : wrong.map((k) => `${k} is ${JSON.stringify(result[k])}, not ${JSON.stringify(want[k])}`).join('; '));
    }
    case 'message_denied': {
      const want = value as Json;
      const denied = (result.denied_messages ?? []) as Json[];
      return done(denied.some((m) => (want.from === undefined || m.from === want.from) && (want.to === undefined || m.to === want.to)) ? undefined : `no message ${JSON.stringify(want)} was denied`);
    }
    case 'stages':
      return done(jsonEqual(result.stages, value) ? undefined : `stages ran were ${JSON.stringify(result.stages)}`);
    case 'limits': {
      const over = exceededLimits(context.case, outcome);
      return done(outcome.limitStopped ? `a limit stopped the run${outcome.error ? `: ${outcome.error}` : ''}` : over.length > 0 ? `over the case's caps: ${over.join(', ')}` : undefined);
    }
    case 'not': {
      const inner = await check(value as Expectation, 0, context);
      return done(inner.passed ? `the expectation held: ${JSON.stringify(value)}` : undefined, { children: [inner] });
    }
    case 'all':
    case 'any': {
      const children: ExpectationResult[] = [];
      for (const [i, child] of (value as Expectation[]).entries()) children.push(await check(child, i, context));
      const held = kind === 'all' ? children.every((c) => c.passed) : children.some((c) => c.passed);
      return done(held ? undefined : kind === 'all' ? 'not every expectation held' : 'no expectation held', { children });
    }
    case 'judge':
      return judge(value as Json, context, done);
    default:
      return done(`unknown expectation "${String(kind)}"`);
  }
}

class JudgeTimeoutError extends Error {}

/** `promise`, or a rejection once `ms` elapses without it settling. */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new JudgeTimeoutError(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error as Error);
      },
    );
  });
}

async function judge(spec: Json, context: ExpectContext, done: (failure: string | undefined, extra?: Partial<ExpectationResult>) => ExpectationResult): Promise<ExpectationResult> {
  const name = String(spec.handler);
  const handler = context.handlers.getJudge(name);
  if (!handler) return done(`judge "${name}" is not registered`);
  const timeoutMs = context.judgeTimeoutMs ?? DEFAULT_JUDGE_TIMEOUT_MS;
  try {
    const c = context.case;
    const verdict = await withTimeout(
      Promise.resolve(
        handler(
          { case: { id: c.id, suite: c.suite, ...(c.description !== undefined ? { description: c.description } : {}) }, input: c.input, result: context.outcome.result, transcript: context.outcome.transcript },
          isObject(spec.with) ? spec.with : {},
        ),
      ),
      timeoutMs,
      `judge "${name}" timed out after ${timeoutMs}ms`,
    );
    if (!isObject(verdict) || typeof verdict.pass !== 'boolean') return done(`judge "${name}" returned no pass verdict`);
    const extra: Partial<ExpectationResult> = {};
    if (typeof verdict.score === 'number') extra.score = verdict.score;
    if (typeof verdict.label === 'string') extra.label = verdict.label;
    if (typeof verdict.reason === 'string') extra.reason = verdict.reason;
    return done(verdict.pass ? undefined : `judge "${name}" failed the attempt${verdict.reason ? `: ${verdict.reason}` : ''}`, extra);
  } catch (error) {
    return done(error instanceof JudgeTimeoutError ? error.message : `judge "${name}" failed: ${(error as Error).message ?? String(error)}`);
  }
}

/** The case's caps (EVALS_SPEC.md §5) the attempt went over. */
export function exceededLimits(c: EvalCase, outcome: AttemptOutcome): string[] {
  const limits = c.limits ?? {};
  const over: string[] = [];
  if (limits.max_turns !== undefined && outcome.turns > limits.max_turns) over.push(`max_turns (${outcome.turns} > ${limits.max_turns})`);
  if (limits.max_tool_calls !== undefined && outcome.toolCalls.length > limits.max_tool_calls) over.push(`max_tool_calls (${outcome.toolCalls.length} > ${limits.max_tool_calls})`);
  if (limits.max_cost_usd !== undefined && outcome.usage.cost_usd > limits.max_cost_usd) over.push(`max_cost_usd (${outcome.usage.cost_usd} > ${limits.max_cost_usd})`);
  const tokens = outcome.usage.input_tokens + outcome.usage.output_tokens;
  if (limits.max_tokens !== undefined && tokens > limits.max_tokens) over.push(`max_tokens (${tokens} > ${limits.max_tokens})`);
  return over;
}
