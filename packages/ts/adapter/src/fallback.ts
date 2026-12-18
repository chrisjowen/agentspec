import { BindingError } from './errors.ts';
import type { Policy } from './policy.ts';
import type { ModelPreferences, Reasoning } from './types.ts';

/** The failure classes adapters map provider errors onto (agent/v1 §5.6). */
export const MODEL_ERROR_CLASSES = ['unavailable', 'overloaded', 'rate_limited', 'context_exceeded', 'refused', 'timeout', 'invalid_output'] as const;
export type ModelErrorClass = (typeof MODEL_ERROR_CLASSES)[number];

/** A model call failed with one of the {@link MODEL_ERROR_CLASSES}. Adapters raise it; the runtime decides what happens next. */
export class ModelError extends Error {
  readonly errorClass: ModelErrorClass;
  constructor(errorClass: ModelErrorClass, message?: string, options?: { cause?: unknown }) {
    super(message ?? `the model failed: ${errorClass}`, options);
    this.name = 'ModelError';
    this.errorClass = errorClass;
  }
}

/** One `model.fallback` rule, parsed. */
export interface FallbackRule {
  on: ModelErrorClass[];
  to: string[];
  after: number;
  reasoning?: Reasoning;
  minContext?: number;
}

/** Parse one validated `model.fallback` rule. */
export function parseFallbackRule(raw: Record<string, unknown>, tokens: (value: number | string) => number): FallbackRule {
  const rule: FallbackRule = { on: raw.on as ModelErrorClass[], to: (raw.to as string[]).map(String), after: typeof raw.after === 'number' ? raw.after : 0 };
  if (typeof raw.reasoning === 'string') rule.reasoning = raw.reasoning as Reasoning;
  if (raw.min_context !== undefined) rule.minContext = tokens(raw.min_context as number | string);
  return rule;
}

/** A family the runtime may switch to, with what it must carry. */
export interface ModelCandidate {
  family: string;
  reasoning?: Reasoning;
  minContext?: number;
  /** The agent has tools, so the model must call them. */
  tools: boolean;
}

/** Whether the harness can serve a candidate with everything it must carry. */
export type Serves = (candidate: ModelCandidate) => boolean;

/** A recorded switch: visible on the turn's result and the session (§5.6). */
export interface ModelSwitch {
  from: string;
  to: string;
  reason: ModelErrorClass;
}

export type FallbackDecision = { action: 'retry' } | { action: 'switch'; to: ModelCandidate } | { action: 'fail'; error: ModelError };

/** Every fallback rule with a non-empty `to` must have a family the harness can serve (checked when the agent loads). */
export function checkFallback(harness: string, prefs: ModelPreferences | undefined, tools: boolean, serves: Serves): void {
  for (const [i, rule] of (prefs?.fallback ?? []).entries()) {
    if (rule.to.length === 0) continue;
    if (!rule.to.some((family) => serves(candidate(prefs, rule, family, tools)))) {
      throw new BindingError(`${harness} can serve none of the families of model.fallback[${i}]: ${rule.to.join(', ')}`);
    }
  }
}

function candidate(prefs: ModelPreferences | undefined, rule: FallbackRule, family: string, tools: boolean): ModelCandidate {
  const reasoning = rule.reasoning ?? prefs?.reasoning;
  const minContext = rule.minContext ?? prefs?.minContext;
  return { family, tools, ...(reasoning !== undefined ? { reasoning } : {}), ...(minContext !== undefined ? { minContext } : {}) };
}

/**
 * A session's model fallback (§5.6). The adapter reports a failed model call; this finds
 * the first rule for its class, retries the current model `after` times, then picks the
 * next family the harness can serve, after `on_model_switch` allows it. A family is used
 * at most once per turn, so fallback never loops. A switch lasts for the rest of the session.
 */
export class ModelFallback {
  readonly #prefs: ModelPreferences | undefined;
  readonly #policy: Policy;
  readonly #tools: boolean;
  /** The family in use: adapters set it when the session starts, and a switch changes it. */
  current: string | undefined;
  /** Every switch in the session, in order. */
  readonly switches: ModelSwitch[] = [];
  #turnSwitches = 0;
  /** Consecutive-failure count per rule (keyed by index into `prefs.fallback`), so one rule's retries never borrow another's budget. */
  #retries = new Map<number, number>();
  #tried = new Set<string>();

  constructor(prefs: ModelPreferences | undefined, policy: Policy, tools: boolean) {
    this.#prefs = prefs;
    this.#policy = policy;
    this.#tools = tools;
  }

  /** Start a turn: retries and the families tried so far start again. */
  beginTurn(): void {
    this.#turnSwitches = this.switches.length;
    this.#retries = new Map();
    this.#tried = new Set(this.current !== undefined ? [this.current] : []);
  }

  /** The switches made in the current turn. */
  get turnSwitches(): ModelSwitch[] {
    return this.switches.slice(this.#turnSwitches);
  }

  /** A model call succeeded: every rule's retry count starts again. */
  succeeded(): void {
    this.#retries = new Map();
  }

  /** Decide what follows a failed model call. */
  async failed(error: ModelError, serves: Serves): Promise<FallbackDecision> {
    const index = this.#prefs?.fallback?.findIndex((r) => r.on.includes(error.errorClass)) ?? -1;
    const rule = index >= 0 ? this.#prefs?.fallback?.[index] : undefined;
    if (!rule) return { action: 'fail', error };
    const retries = this.#retries.get(index) ?? 0;
    if (retries < rule.after) {
      this.#retries.set(index, retries + 1);
      return { action: 'retry' };
    }
    for (const family of rule.to) {
      if (this.#tried.has(family)) continue;
      const next = candidate(this.#prefs, rule, family, this.#tools);
      if (!serves(next)) continue;
      this.#tried.add(family);
      const from = this.current ?? 'unknown';
      const decision = await this.#policy.evaluate('on_model_switch', { from, to: family, reason: error.errorClass });
      if (decision.verdict === 'deny') return { action: 'fail', error };
      this.switches.push({ from, to: family, reason: error.errorClass });
      this.current = family;
      this.#retries.delete(index);
      return { action: 'switch', to: next };
    }
    return { action: 'fail', error };
  }
}
