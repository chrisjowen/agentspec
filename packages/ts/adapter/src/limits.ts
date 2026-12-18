import { limitCaps, type LimitCap } from 'crewcompose';
import type { Policy } from './policy.ts';

export type { LimitCap } from 'crewcompose';

/** An agent's `limits` (agent/v1 §7.5), parsed: each declared cap as a number (durations in ms). */
export interface AgentLimits {
  caps: Partial<Record<LimitCap, number>>;
  onExceeded: 'end_turn' | 'end_session';
}

/** A session's counters, as turn results, `on_limit` and `on_session_end` report them. */
export interface Usage {
  turns: number;
  /** Model calls in the current (or last) turn. */
  steps: number;
  toolCalls: number;
  tokens: { input: number; output: number; total: number };
  costUsd: number;
  elapsedMs: number;
}

/** Tokens and cost one model call (or a whole turn) reported. */
export interface ReportedUsage {
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  costUsd?: number | undefined;
}

/** Parse a validated `limits` block; undefined when the agent declares none. */
export function parseLimits(raw: unknown): AgentLimits | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const onExceeded = (raw as { on_exceeded?: unknown }).on_exceeded === 'end_session' ? 'end_session' : 'end_turn';
  return { caps: Object.fromEntries(limitCaps(raw)), onExceeded };
}

/** An agent's limits tightened by a crew's `overrides.limits`: each cap is the smaller of the two. */
export function tightenLimits(own: AgentLimits | undefined, overrides: Partial<Record<LimitCap, number>> | undefined): AgentLimits | undefined {
  if (!overrides || Object.keys(overrides).length === 0) return own;
  const caps: Partial<Record<LimitCap, number>> = { ...own?.caps };
  for (const [cap, value] of Object.entries(overrides) as [LimitCap, number][]) caps[cap] = Math.min(value, caps[cap] ?? Number.POSITIVE_INFINITY);
  return { caps, onExceeded: own?.onExceeded ?? 'end_turn' };
}

/** A limit tripped: the turn (or session) ends with the status `limit-exceeded`. */
export class LimitExceededError extends Error {
  readonly limit: LimitCap;
  readonly counters: Usage;
  constructor(limit: LimitCap, counters: Usage) {
    super(`limit-exceeded: ${limit}`);
    this.name = 'LimitExceededError';
    this.limit = limit;
    this.counters = counters;
  }
}

/**
 * What an adapter reports to a session's limits. Adapters that emulate `limits.steps`
 * call `step()` before every model call and let its error end the turn; adapters that
 * emulate `limits.tokens` report each call's usage. `signal` aborts when a limit ends the turn.
 */
export interface LimitGate {
  step(): Promise<void>;
  usage(reported: ReportedUsage): void;
  readonly signal: AbortSignal;
}

/** How long a turn may take to wind down after a wall-clock limit aborted it before the session is ended. */
const GRACE_MS = 2_000;

/**
 * Counts one session against its limits, enforced before the agent's guards (§7.5). A
 * trip first fires `on_limit`; when guards are attached and allow, the cap grows by its
 * declared value once, and the session goes on.
 */
export class SessionMeter implements LimitGate {
  readonly spec: AgentLimits | undefined;
  readonly #policy: Policy;
  readonly #caps: Partial<Record<LimitCap, number>>;
  readonly #started = Date.now();
  #turns = 0;
  #steps = 0;
  #toolCalls = 0;
  #tokens = { input: 0, output: 0 };
  #cost = 0;
  #reportedThisTurn = { input: 0, output: 0, cost: 0 };
  #turnStarted = Date.now();
  #controller = new AbortController();
  /** The limit that ended the current turn, if one did. */
  tripped: LimitExceededError | undefined;
  /** True once a limit ended the session (or a timed-out turn would not wind down). */
  sessionEnded = false;

  constructor(spec: AgentLimits | undefined, policy: Policy) {
    this.spec = spec;
    this.#policy = policy;
    this.#caps = { ...spec?.caps };
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  get counters(): Usage {
    return {
      turns: this.#turns,
      steps: this.#steps,
      toolCalls: this.#toolCalls,
      tokens: { input: this.#tokens.input, output: this.#tokens.output, total: this.#tokens.input + this.#tokens.output },
      costUsd: this.#cost,
      elapsedMs: Date.now() - this.#started,
    };
  }

  /**
   * Continue from a stored session's counters (turns, tool calls, tokens and spend), so resuming
   * does not reset a budget (§7.5). Wall-clock time starts again with the resumed session.
   */
  restore(counters: Usage): void {
    this.#turns = counters.turns;
    this.#toolCalls = counters.toolCalls;
    this.#tokens = { input: counters.tokens.input, output: counters.tokens.output };
    this.#cost = counters.costUsd;
  }

  /** Whether the adapter must report costs: the agent declares `budget_usd`. */
  get needsCost(): boolean {
    return this.#caps.budget_usd !== undefined;
  }

  /** Before a turn: refuse it when a session-wide limit is spent, then start its clock. */
  async beginTurn(): Promise<void> {
    this.tripped = undefined;
    this.#controller = new AbortController();
    this.#steps = 0;
    this.#reportedThisTurn = { input: 0, output: 0, cost: 0 };
    await this.#check('timeout', () => Date.now() - this.#started, true);
    await this.#check('max_turns', () => this.#turns + 1);
    await this.#spent();
    this.#turns++;
    this.#turnStarted = Date.now();
  }

  async step(): Promise<void> {
    if (this.tripped) throw this.tripped;
    await this.#check('max_steps', () => this.#steps + 1);
    await this.#spent();
    this.#steps++;
  }

  usage(reported: ReportedUsage): void {
    this.#add(reported);
    this.#reportedThisTurn.input += reported.inputTokens ?? 0;
    this.#reportedThisTurn.output += reported.outputTokens ?? 0;
    this.#reportedThisTurn.cost += reported.costUsd ?? 0;
  }

  /** What a sub-agent spent, counted against this session (tokens and cost, §7.5). */
  addSpend(usage: Usage): void {
    this.#add({ inputTokens: usage.tokens.input, outputTokens: usage.tokens.output, costUsd: usage.costUsd });
  }

  /** A turn's own totals: whatever its per-call reports did not already count. */
  settleTurn(totals: ReportedUsage): void {
    this.#add({
      inputTokens: Math.max(0, (totals.inputTokens ?? 0) - this.#reportedThisTurn.input),
      outputTokens: Math.max(0, (totals.outputTokens ?? 0) - this.#reportedThisTurn.output),
      costUsd: Math.max(0, (totals.costUsd ?? 0) - this.#reportedThisTurn.cost),
    });
  }

  /** Before a tool call runs: the reason it is refused, or undefined. Counted whether or not a guard later denies it. */
  async toolCall(): Promise<string | undefined> {
    if (this.tripped) return this.tripped.message;
    try {
      await this.#check('max_tool_calls', () => this.#toolCalls + 1, false, false);
    } catch (error) {
      if (error instanceof LimitExceededError) return error.message;
      throw error;
    }
    this.#toolCalls++;
    return undefined;
  }

  /**
   * Run a turn under the wall-clock limits: when one trips (and `on_limit` does not extend
   * it) the turn's signal aborts and the turn ends with that limit. A turn that does not
   * wind down within a grace period ends the session. `external`, when given, also aborts
   * the turn's signal; when it aborts because a calling session's own limit tripped (its
   * reason is a `LimitExceededError`), this turn ends with that same limit. Any other
   * external abort (a host's own cancellation) propagates as itself, without marking this
   * session's limits tripped.
   */
  async run<T>(work: (signal: AbortSignal) => Promise<T>, external?: AbortSignal): Promise<T> {
    if (external) {
      const onAbort = () => this.#controller.abort(external.reason);
      if (external.aborted) onAbort();
      else external.addEventListener('abort', onAbort, { once: true });
    }
    const pending = work(this.#controller.signal);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    const clock = new Promise<never>((_, reject) => {
      const arm = () => {
        const next = this.#nextDeadline();
        if (!next || done) return;
        timer = setTimeout(() => {
          const since = next.limit === 'timeout' ? this.#started : this.#turnStarted;
          void this.#check(next.limit, () => Date.now() - since, true).then(arm, (error: unknown) => {
            if (done) return;
            this.#controller.abort(error);
            reject(error);
          });
        }, Math.max(0, next.at - Date.now()));
        (timer as { unref?: () => void }).unref?.();
      };
      arm();
    });
    clock.catch(() => {});
    try {
      return await Promise.race([pending, clock]);
    } catch (error) {
      if (external?.aborted && !(error instanceof LimitExceededError)) {
        if (external.reason instanceof LimitExceededError) {
          const settled = await Promise.race([pending.then(() => true, () => true), sleep(GRACE_MS).then(() => false)]);
          if (!settled) this.sessionEnded = true;
          this.tripped = external.reason;
          throw external.reason;
        }
        throw external.reason;
      }
      if (error instanceof LimitExceededError && this.#controller.signal.aborted) {
        const settled = await Promise.race([pending.then(() => true, () => true), sleep(GRACE_MS).then(() => false)]);
        if (!settled) this.sessionEnded = true;
      }
      throw error;
    } finally {
      done = true;
      clearTimeout(timer);
    }
  }

  #add(reported: ReportedUsage): void {
    this.#tokens.input += reported.inputTokens ?? 0;
    this.#tokens.output += reported.outputTokens ?? 0;
    this.#cost += reported.costUsd ?? 0;
  }

  /** Tokens and spend are checked before work starts: a session that has spent its cap does no more. */
  async #spent(): Promise<void> {
    await this.#check('tokens.input', () => this.#tokens.input, true);
    await this.#check('tokens.output', () => this.#tokens.output, true);
    await this.#check('tokens.total', () => this.#tokens.input + this.#tokens.output, true);
    await this.#check('budget_usd', () => this.#cost, true);
  }

  #deadline(limit: 'timeout' | 'turn_timeout'): number | undefined {
    const cap = this.#caps[limit];
    if (cap === undefined) return undefined;
    return (limit === 'timeout' ? this.#started : this.#turnStarted) + cap;
  }

  #nextDeadline(): { limit: 'timeout' | 'turn_timeout'; at: number } | undefined {
    const session = this.#deadline('timeout');
    const turn = this.#deadline('turn_timeout');
    if (session === undefined && turn === undefined) return undefined;
    if (turn === undefined || (session !== undefined && session <= turn)) return { limit: 'timeout', at: session! };
    return { limit: 'turn_timeout', at: turn };
  }

  /**
   * Trip `limit` when `used` passes its cap (or reaches it, for spend), unless an
   * `on_limit` guard extends it. A trip that ends the turn is remembered; `timeout` and
   * `on_exceeded: end_session` end the session too.
   */
  async #check(limit: LimitCap, used: () => number, reached = false, endsTurn = true): Promise<void> {
    for (;;) {
      const cap = this.#caps[limit];
      if (cap === undefined) return;
      const value = used();
      if (reached ? value < cap : value <= cap) return;
      if (!(await this.#extend(limit, cap, value))) break;
    }
    const error = new LimitExceededError(limit, this.counters);
    if (!endsTurn) throw error;
    this.tripped = error;
    if (limit === 'timeout' || this.spec?.onExceeded === 'end_session') this.sessionEnded = true;
    throw error;
  }

  async #extend(limit: LimitCap, cap: number, used: number): Promise<boolean> {
    const decision = await this.#policy.evaluate('on_limit', { limit, cap, used, counters: this.counters });
    if (!this.#policy.guarded('on_limit') || decision.verdict !== 'allow') return false;
    this.#caps[limit] = cap + (this.spec?.caps[limit] ?? cap);
    return true;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as { unref?: () => void }).unref?.();
  });
}
