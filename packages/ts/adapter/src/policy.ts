import { pathGlobMatch } from 'crewcompose';
import type { GuardResult, HandlerRegistry, PolicyEvent, SessionInfo, Verdict } from './handlers.ts';
import type { HandlerEntry, Match } from './types.ts';

/** Where a policy's hooks and guards come from: an agent, or a crew. */
export interface PolicySource {
  hooks: Record<string, HandlerEntry[]>;
  guards: Record<string, HandlerEntry[]>;
}

/** The event fields `match:` can narrow on. */
export type Subject = Pick<
  PolicyEvent,
  'tool' | 'mcp' | 'skill' | 'memory' | 'knowledge' | 'from' | 'to' | 'command' | 'workflow' | 'stage' | 'gate' | 'trigger' | 'component' | 'media' | 'paths' | 'hosts'
>;

/** Every field of {@link Subject}. */
export const SUBJECT_KEYS = ['tool', 'mcp', 'skill', 'memory', 'knowledge', 'from', 'to', 'command', 'workflow', 'stage', 'gate', 'trigger', 'component', 'media'] as const;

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

/**
 * An entry runs only if every key its `match` gives matches the event; a key the event does not
 * involve never matches. `component` holds a whole UI tree's components, and `media` the event's file parts' media types; each matches if any of its values does.
 * `path` (with `access`) matches when one of the call's path arguments does, and `host` when one
 * of its URL arguments' hosts does.
 */
export function matches(match: Match | undefined, event: Subject): boolean {
  if (!match) return true;
  for (const key of SUBJECT_KEYS) {
    const globs = match[key];
    if (!globs) continue;
    const value = event[key];
    const values = value === undefined ? [] : Array.isArray(value) ? value : [value];
    if (!globs.some((g) => values.some((v) => globMatch(g, v)))) return false;
  }
  if (match.path || match.access) {
    const hit = (event.paths ?? []).some(
      (p) => (!match.path || match.path.some((g) => pathGlobMatch(g, p.path))) && (!match.access || match.access === p.access),
    );
    if (!hit) return false;
  }
  if (match.host && !(event.hosts ?? []).some((h) => match.host!.some((g) => globMatch(g.toLowerCase(), h.toLowerCase())))) return false;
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

/** What one guard said about an event. A guard that threw (or is not registered) shows as `error`, which denies. */
export interface GuardTrace {
  handler: string;
  verdict: Verdict | 'error';
  reason?: string;
}

/** Whether one hook ran cleanly. */
export interface HookTrace {
  handler: string;
  ok: boolean;
  error?: string;
}

/**
 * One evaluated event, as an observer sees it: every guard that matched and its verdict,
 * the approver's answer when a guard asked, the final decision and every hook that ran.
 * Events with no hooks or guards attached are reported too, so an observer sees the whole
 * session: its start and end, each turn, each tool call and, for crews, each message.
 */
export interface PolicyTrace {
  event: PolicyEvent;
  guards: GuardTrace[];
  /** Present when a guard said `ask`: the guards that asked and what the approver decided. */
  approval?: { handlers: string[]; approved: boolean };
  decision: Decision;
  hooks: HookTrace[];
}

/** Receives every evaluated event. It must not throw; if it does, the error is ignored. */
export type PolicyObserver = (trace: PolicyTrace) => void;

/**
 * What a guard layer the runtime owns said about an event, decided before the agent's guards
 * run (§7.4): the emulated workspace guard. A deny is final; undefined leaves the decision to
 * the agent's guards.
 */
export interface RuntimeVerdict {
  /** The name a trace shows for the layer, e.g. `workspace`. */
  name: string;
  decision: Decision | undefined;
}

export interface PolicyOptions {
  handlers: HandlerRegistry;
  approve?: Approver | undefined;
  /** Called when a hook throws; the session carries on. */
  onHookError?: ((failure: HookFailure) => void) | undefined;
  /** Called after every event is evaluated, for tracing and audit. */
  observe?: PolicyObserver | undefined;
}

function normalise(result: GuardResult): { verdict: Verdict; reason?: string } {
  if (typeof result === 'string') return { verdict: result };
  return result;
}

/**
 * Evaluates an agent's (or a crew's) guards and runs its hooks for one session, following
 * agent/v1 §7.4: guards in written order with the first `deny` final, one `ask`
 * for all asking guards, failures deny, then hooks with the final verdict.
 */
export class Policy {
  readonly #agent: PolicySource;
  readonly #options: PolicyOptions;
  readonly session: SessionInfo;
  readonly hookFailures: HookFailure[] = [];

  constructor(agent: PolicySource, session: SessionInfo, options: PolicyOptions) {
    this.#agent = agent;
    this.session = session;
    this.#options = options;
  }

  /** Whether any guard or hook is attached to `event`. Adapters may skip work for events nobody watches. */
  watches(event: string): boolean {
    return (this.#agent.guards[event]?.length ?? 0) > 0 || (this.#agent.hooks[event]?.length ?? 0) > 0;
  }

  /** Whether any guard is attached to `event`. */
  guarded(event: string): boolean {
    return (this.#agent.guards[event]?.length ?? 0) > 0;
  }

  /** Evaluate guards and run hooks for one event, after a runtime layer's verdict when there is one. */
  async evaluate(name: string, data: Record<string, unknown> = {}, subject: Subject = {}, runtime?: RuntimeVerdict): Promise<Decision> {
    const event: PolicyEvent = { name, data, session: this.session };
    for (const key of SUBJECT_KEYS) {
      const value = subject[key];
      if (value !== undefined) (event as unknown as Record<string, unknown>)[key] = value;
    }
    if (subject.paths) event.paths = subject.paths;
    if (subject.hosts) event.hosts = subject.hosts;

    const trace: PolicyTrace = { event, guards: [], decision: { verdict: 'allow', asked: false }, hooks: [] };
    const layer = runtime?.decision;
    if (runtime && layer) trace.guards.push({ handler: runtime.name, verdict: layer.verdict, ...(layer.reason !== undefined ? { reason: layer.reason } : {}) });
    trace.decision = layer?.verdict === 'deny' ? layer : await this.#guards(event, this.#agent.guards[name] ?? [], trace);
    await this.#hooks(event, this.#agent.hooks[name] ?? [], trace.decision.verdict, trace);
    if (this.#options.observe) {
      try {
        this.#options.observe(trace);
      } catch {
        // An observer never changes the outcome.
      }
    }
    return trace.decision;
  }

  async #guards(event: PolicyEvent, entries: HandlerEntry[], trace: PolicyTrace): Promise<Decision> {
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
        const reason = `guard "${entry.handler}" failed: ${(error as Error).message ?? String(error)}`;
        trace.guards.push({ handler: entry.handler, verdict: 'error', reason });
        return { verdict: 'deny', reason, asked: false };
      }
      trace.guards.push({ handler: entry.handler, verdict: result.verdict, ...(result.reason !== undefined ? { reason: result.reason } : {}) });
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
    trace.approval = { handlers: asking, approved };
    if (approved) return { verdict: 'allow', asked: true };
    const reason = this.#options.approve ? `the user declined (asked by ${asking.join(', ')})` : `approval required by ${asking.join(', ')} but no approver is configured`;
    return { verdict: 'deny', reason, asked: true };
  }

  async #hooks(event: PolicyEvent, entries: HandlerEntry[], verdict: 'allow' | 'deny', trace: PolicyTrace): Promise<void> {
    for (const entry of entries) {
      if (!matches(entry.match, event)) continue;
      try {
        const hook = this.#options.handlers.getHook(entry.handler);
        if (!hook) throw new Error(`hook handler "${entry.handler}" is not registered`);
        await hook({ ...event, verdict }, entry.with);
        trace.hooks.push({ handler: entry.handler, ok: true });
      } catch (error) {
        const failure = { event: event.name, handler: entry.handler, error };
        trace.hooks.push({ handler: entry.handler, ok: false, error: (error as Error)?.message ?? String(error) });
        this.hookFailures.push(failure);
        this.#options.onHookError?.(failure);
      }
    }
  }
}
