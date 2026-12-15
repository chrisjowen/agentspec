import type { GuardResult, HandlerRegistry, PolicyEvent, SessionInfo, Verdict } from './handlers.ts';
import type { HandlerEntry, Match, ResolvedAgent } from './types.ts';

/** Whether `name` matches a glob: `*` is any run of characters, `?` exactly one, everything else itself. */
export function globMatch(glob: string, name: string): boolean {
  let pattern = '^';
  for (const ch of glob) {
    if (ch === '*') pattern += '[\\s\\S]*';
    else if (ch === '?') pattern += '[\\s\\S]';
    else pattern += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`${pattern}$`, 'u').test(name);
}

/** An entry runs only if every key its `match` gives matches the event; a key the event does not involve never matches. */
export function matches(match: Match | undefined, event: Pick<PolicyEvent, 'tool' | 'mcp' | 'skill'>): boolean {
  if (!match) return true;
  for (const key of ['tool', 'mcp', 'skill'] as const) {
    const globs = match[key];
    if (!globs) continue;
    const value = event[key];
    if (value === undefined || !globs.some((g) => globMatch(g, value))) return false;
  }
  return true;
}

export interface ApprovalRequest {
  event: PolicyEvent;
  /** The guards that asked. */
  handlers: string[];
  reasons: string[];
}

/** Obtains the user's decision when a guard says `ask`. Returning false (or having no approver) denies. */
export type Approver = (request: ApprovalRequest) => boolean | Promise<boolean>;

export interface Decision {
  verdict: 'allow' | 'deny';
  /** Why the action was denied, for the model or the caller. */
  reason?: string;
  /** The verdict before an `ask` was resolved. */
  asked: boolean;
}

export interface HookFailure {
  event: string;
  handler: string;
  error: unknown;
}

export interface PolicyOptions {
  handlers: HandlerRegistry;
  approve?: Approver | undefined;
  /** Called when a hook throws; the session carries on. */
  onHookError?: ((failure: HookFailure) => void) | undefined;
}

function normalise(result: GuardResult): { verdict: Verdict; reason?: string } {
  if (typeof result === 'string') return { verdict: result };
  return result;
}

/**
 * Evaluates an agent's guards and runs its hooks for one session, following
 * agent/v1 §7.4: guards in written order with the first `deny` final, one `ask`
 * for all asking guards, failures deny, then hooks with the final verdict.
 */
export class Policy {
  readonly #agent: ResolvedAgent;
  readonly #options: PolicyOptions;
  readonly session: SessionInfo;
  readonly hookFailures: HookFailure[] = [];

  constructor(agent: ResolvedAgent, session: SessionInfo, options: PolicyOptions) {
    this.#agent = agent;
    this.session = session;
    this.#options = options;
  }

  /** Whether any guard or hook is attached to `event`. Adapters may skip work for events nobody watches. */
  watches(event: string): boolean {
    return (this.#agent.guards[event]?.length ?? 0) > 0 || (this.#agent.hooks[event]?.length ?? 0) > 0;
  }

  /** Evaluate guards and run hooks for one event. */
  async evaluate(name: string, data: Record<string, unknown> = {}, subject: Pick<PolicyEvent, 'tool' | 'mcp' | 'skill'> = {}): Promise<Decision> {
    const event: PolicyEvent = { name, data, session: this.session };
    if (subject.tool !== undefined) event.tool = subject.tool;
    if (subject.mcp !== undefined) event.mcp = subject.mcp;
    if (subject.skill !== undefined) event.skill = subject.skill;

    const decision = await this.#guards(event, this.#agent.guards[name] ?? []);
    await this.#hooks(event, this.#agent.hooks[name] ?? [], decision.verdict);
    return decision;
  }

  async #guards(event: PolicyEvent, entries: HandlerEntry[]): Promise<Decision> {
    const asking: string[] = [];
    const reasons: string[] = [];
    for (const entry of entries) {
      if (!matches(entry.match, event)) continue;
      const guard = this.#options.handlers.getGuard(entry.handler);
      let result: { verdict: Verdict; reason?: string };
      try {
        if (!guard) throw new Error(`guard handler "${entry.handler}" is not registered`);
        result = normalise(await guard(event, entry.with));
      } catch (error) {
        return { verdict: 'deny', reason: `guard "${entry.handler}" failed: ${(error as Error).message ?? String(error)}`, asked: false };
      }
      if (result.verdict === 'deny') {
        return { verdict: 'deny', reason: result.reason ?? `denied by guard "${entry.handler}"`, asked: false };
      }
      if (result.verdict === 'ask') {
        asking.push(entry.handler);
        if (result.reason) reasons.push(result.reason);
      }
    }
    if (asking.length === 0) return { verdict: 'allow', asked: false };

    let approved = false;
    try {
      approved = this.#options.approve ? await this.#options.approve({ event, handlers: asking, reasons }) : false;
    } catch {
      approved = false;
    }
    if (approved) return { verdict: 'allow', asked: true };
    const reason = this.#options.approve ? `the user declined (asked by ${asking.join(', ')})` : `approval required by ${asking.join(', ')} but no approver is configured`;
    return { verdict: 'deny', reason, asked: true };
  }

  async #hooks(event: PolicyEvent, entries: HandlerEntry[], verdict: 'allow' | 'deny'): Promise<void> {
    for (const entry of entries) {
      if (!matches(entry.match, event)) continue;
      try {
        const hook = this.#options.handlers.getHook(entry.handler);
        if (!hook) throw new Error(`hook handler "${entry.handler}" is not registered`);
        await hook({ ...event, verdict }, entry.with);
      } catch (error) {
        const failure = { event: event.name, handler: entry.handler, error };
        this.hookFailures.push(failure);
        this.#options.onHookError?.(failure);
      }
    }
  }
}
