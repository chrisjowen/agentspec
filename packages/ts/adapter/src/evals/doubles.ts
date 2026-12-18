import type { HarnessAdapter, ToolImplementation } from '../adapter.ts';
import type { CapabilityMatrix } from '../capabilities.ts';
import type { CrewCapabilities } from '../crew/types.ts';
import type { GateDecision } from '../handlers.ts';
import type { HumanChannel } from '../human.ts';
import type { Approver } from '../policy.ts';
import { toText } from '../runtime.ts';
import { test } from '../workflow/template.ts';
import type { Double, DoubleEntry, HumanAnswer } from './types.ts';

/** A tool double that answered with `fails`, or no double that matched: the call fails with this. */
export class DoubleFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DoubleFailure';
  }
}

/** What a double says for a call: a value, a failure, or "use the real thing". */
export type Answer = { kind: 'returns'; value: unknown } | { kind: 'fails'; message: string } | { kind: 'live' };

/** The answer of the first entry whose `when` holds over `scope` (EVALS_SPEC.md §3). */
export function answer(double: Double, scope: Record<string, unknown>, what: string): Answer {
  const entries: DoubleEntry[] = Array.isArray(double) ? double : [double];
  for (const entry of entries) {
    if (entry.when !== undefined && !test(entry.when, scope)) continue;
    if (entry.live) return { kind: 'live' };
    if (entry.fails !== undefined) return { kind: 'fails', message: entry.fails };
    return { kind: 'returns', value: entry.returns };
  }
  return { kind: 'fails', message: `no double matched for ${what}` };
}

/** Whether a double is the `live` opt-in (only an unconditional `{ live: true }` is). */
export function isLive(double: Double | undefined): boolean {
  return double !== undefined && !Array.isArray(double) && double.live === true;
}

/** A tool implementation answering from a double, or failing when the tool has none. */
export function toolDouble(name: string, double: Double | undefined): ToolImplementation {
  return (args) => {
    if (double === undefined) throw new DoubleFailure(`no double for tool "${name}"`);
    const result = answer(double, { args }, `tool "${name}"`);
    if (result.kind === 'fails') throw new DoubleFailure(result.message);
    if (result.kind === 'live') throw new DoubleFailure(`tool "${name}" has a conditional live double; live must be unconditional`);
    return result.value;
  };
}

/** Answers from `fixtures.human`, in order; once they run out, the person declines. */
export class HumanScript {
  readonly #answers: HumanAnswer[];
  /** The questions put to the person, in order. */
  readonly asked: string[] = [];

  constructor(answers: HumanAnswer[] = []) {
    this.#answers = [...answers];
  }

  #next(): Exclude<HumanAnswer, string> {
    const next = this.#answers.shift() ?? { verdict: 'deny', reason: 'the eval script has no more answers' };
    return typeof next === 'string' ? { verdict: next } : next;
  }

  /** For a guard's `ask`: `approve` allows; anything else declines. */
  readonly approve: Approver = (request) => {
    this.asked.push(`${request.event.name}${request.event.tool !== undefined ? `:${request.event.tool}` : ''}`);
    return this.#next().verdict === 'approve';
  };

  /** For crew/v2 `human` gates and the human@1 pattern. */
  readonly channel: HumanChannel = {
    ask: async (request) => {
      this.asked.push(request.question);
      const next = this.#next();
      const decision: GateDecision = { verdict: next.verdict };
      if (next.reason !== undefined) decision.reason = next.reason;
      if (next.instructions !== undefined) decision.instructions = next.instructions;
      if (next.data !== undefined) decision.data = next.data;
      return decision;
    },
  };
}

const native = { support: 'native' as const, note: 'Answered by an eval double.' };
const everything: CrewCapabilities = { native_subagents: false, parallel_sessions: true, structured_output: false, streaming: false, cost_reporting: true };

/**
 * A harness whose every session answers from a member's double, for eval cases that stand a
 * crew member in (EVALS_SPEC.md §3). The double's `when` sees `{ message: { to, content } }`.
 */
export function memberDoubleAdapter(member: string, double: Double): HarnessAdapter {
  const capabilities = new Proxy({} as CapabilityMatrix, { get: () => native });
  return {
    id: 'eval-double',
    capabilities,
    crew: everything,
    prepare() {},
    async createSession() {
      return {
        send: async (input) => {
          const result = answer(double, { message: { to: member, content: input } }, `member "${member}"`);
          if (result.kind === 'fails') throw new DoubleFailure(result.message);
          if (result.kind === 'live') throw new DoubleFailure(`member "${member}" cannot be live inside a double`);
          return { text: toText(result.value), costUsd: 0 };
        },
        async close() {},
      };
    },
  };
}
