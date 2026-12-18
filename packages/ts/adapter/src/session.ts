import type { HarnessSession, SessionPlan, TokenUsage } from './adapter.ts';
import { SessionDeniedError } from './errors.ts';
import type { SessionSources } from './memory/sources.ts';
import { answer, produce, type SessionOutput } from './output.ts';
import type { Policy, Subject } from './policy.ts';
import { redactSecrets, type TurnRecorder } from './sessions/recorder.ts';
import type { SessionStore, TurnRecord } from './sessions/types.ts';
import type { UiEvent } from './ui.ts';

export type TurnResult =
  | {
      status: 'ok';
      text: string;
      ended: boolean;
      costUsd?: number;
      usage?: TokenUsage;
      /** The answer's validated value, for an agent that declares an `output` (§5.4): typed JSON, or a ui@1 component tree. */
      output?: unknown;
      /** For kind ui: the tree as the `ui` stream event, next to its text fallback. */
      ui?: UiEvent;
      /** For kind ui: why an `after_ui` guard withheld the tree; `text` carries the fallback instead. */
      uiWithheld?: string;
    }
  /** The answer did not match the declared output after every retry; nothing of it is delivered. What it cost is kept. */
  | {
      status: 'invalid';
      event: 'output';
      code: 'output-invalid';
      reason: string;
      errors: string[];
      ended: boolean;
      costUsd?: number;
      usage?: TokenUsage;
    }
  /** A `before_turn` guard denied the input; the harness never saw it. */
  | { status: 'denied'; event: 'before_turn'; reason: string; ended: boolean }
  /** A `before_response` guard withheld the response. What the harness reported it cost is kept: it was still spent. */
  | { status: 'withheld'; event: 'before_response'; reason: string; ended: boolean; costUsd?: number; usage?: TokenUsage };

/** How a session keeps its turns and reaches its memories: everything but the harness and the policy. */
export interface SessionRuntime {
  store: SessionStore;
  sources: SessionSources;
  recorder: TurnRecorder;
  /** Filled secret values (value → name), kept out of stored turns. */
  filled: ReadonlyMap<string, string>;
  /** The host's own redaction, applied after secrets are replaced. */
  redact?: ((turn: TurnRecord) => TurnRecord | Promise<TurnRecord>) | undefined;
  /** How many turns are already stored (a resumed session continues after them). */
  turns: number;
  /** Whether the session was resumed from its store. */
  resumed: boolean;
}

/** Where one session's finished turns go: its store, filled secrets replaced by their placeholders and the host's redaction applied. */
export class TurnStore {
  readonly #id: string;
  readonly #runtime: SessionRuntime;
  #turns: number;

  constructor(id: string, runtime: SessionRuntime) {
    this.#id = id;
    this.#runtime = runtime;
    this.#turns = runtime.turns;
  }

  /** Append a finished turn, with what it recorded and the memories it wrote. A store failure fails the turn. */
  async append(at: string, input: string, result: TurnResult): Promise<void> {
    const runtime = this.#runtime;
    const { toolCalls, events } = runtime.recorder.take();
    let turn: TurnRecord = { version: 1, index: this.#turns, at, input, status: result.status, ended: result.ended, toolCalls, events };
    if (result.status === 'ok') turn.output = result.text;
    else turn.reason = result.reason;
    const written = runtime.sources.drainWrites();
    if (written.length > 0) turn.memoryWrites = written;
    // A withheld response was still paid for; a denied turn never reached the harness.
    if (result.status !== 'denied' && result.costUsd !== undefined) turn.costUsd = result.costUsd;
    turn = redactSecrets(turn, runtime.filled);
    if (runtime.redact) turn = await runtime.redact(turn);
    await runtime.store.appendTurn(this.#id, turn);
    this.#turns += 1;
  }
}

/**
 * A session a harness runs itself, as a native sub-agent of another session: the plan it is
 * given, and its stored session, created by `start` once its `on_session_start` allows it.
 */
export interface NativeSession {
  plan: SessionPlan;
  /** How the delegate produces its declared output, when it has one (always emulated: see `CrewContext.nativeSubagent`). */
  output?: SessionOutput;
  start(): Promise<TurnStore>;
}

export class AgentSession {
  readonly id: string;
  readonly policy: Policy;
  readonly #harness: HarnessSession;
  readonly #runtime: SessionRuntime | undefined;
  readonly #store: TurnStore | undefined;
  readonly #output: SessionOutput | undefined;
  #ended = false;
  #closed = false;
  #answers = 0;

  constructor(id: string, policy: Policy, harness: HarnessSession, runtime?: SessionRuntime, output?: SessionOutput) {
    this.id = id;
    this.policy = policy;
    this.#harness = harness;
    this.#runtime = runtime;
    this.#store = runtime ? new TurnStore(id, runtime) : undefined;
    this.#output = output;
  }

  /** True once an `after_turn` guard has denied: no further turns run. */
  get ended(): boolean {
    return this.#ended;
  }

  /** Whether this session was resumed from its store rather than started. */
  get resumed(): boolean {
    return this.#runtime?.resumed ?? false;
  }

  /**
   * Process one user turn through `before_turn`, automatic recall, the harness (and, for a
   * declared output, its validation and retries), `before_response` and `after_turn`, then
   * `write: auto` memories, and store the turn.
   */
  async turn(input: string): Promise<TurnResult> {
    if (this.#ended || this.#closed) throw new SessionDeniedError('after_turn', 'the session has ended');
    const at = new Date().toISOString();
    const before = await this.policy.evaluate('before_turn', { input });
    if (before.verdict === 'deny') {
      return this.#stored(at, input, { status: 'denied', event: 'before_turn', reason: before.reason ?? 'denied', ended: false });
    }

    const sources = this.#runtime?.sources;
    // What automatic recall finds, and any `write: auto` fact a guard refused last turn, arrive ahead of the input.
    const prompt = sources ? await sources.augment(input) : input;
    const turn = await this.#harness.send(prompt);
    let shaped: Awaited<ReturnType<typeof answer>> = { text: turn.text };
    let costUsd = turn.costUsd;
    const usage = turn.usage;
    if (this.#output) {
      const produced = await produce(this.#output, this.#harness, turn);
      costUsd = produced.costUsd;
      if (produced.errors.length > 0) {
        const retries = this.#output.spec.retries;
        const reason = `the answer did not match the declared output after ${retries + 1} attempt${retries ? 's' : ''}: ${produced.errors.join('; ')}`;
        const spent = { ...(costUsd !== undefined ? { costUsd } : {}), ...(usage !== undefined ? { usage } : {}) };
        return this.#stored(at, input, { status: 'invalid', event: 'output', code: 'output-invalid', reason, errors: produced.errors, ended: this.#ended, ...spent });
      }
      shaped = await answer(this.#output.spec, produced, this.policy, input, `${this.id}:ui:${++this.#answers}`);
    }
    const { text } = shaped;
    const extra = { ...(shaped.output !== undefined ? { output: shaped.output } : {}), ...(shaped.ui ? { ui: shaped.ui } : {}) };
    const spent = { ...(costUsd !== undefined ? { costUsd } : {}), ...(usage !== undefined ? { usage } : {}) };
    const response = await this.policy.evaluate('before_response', { input, response: text, ...extra });
    const after = await this.policy.evaluate('after_turn', { input, response: response.verdict === 'allow' ? text : undefined, ...spent });
    if (after.verdict === 'deny') this.#ended = true;
    if (response.verdict === 'deny') {
      return this.#stored(at, input, { status: 'withheld', event: 'before_response', reason: response.reason ?? 'withheld', ended: this.#ended, ...spent });
    }
    await sources?.extract(input, text);
    const uiWithheld = shaped.uiWithheld !== undefined ? { uiWithheld: shaped.uiWithheld } : {};
    return this.#stored(at, input, { status: 'ok', text, ended: this.#ended, ...spent, ...extra, ...uiWithheld });
  }

  /** Fire an extension-defined event (the runtime cannot know when those happen). Returns the guards' decision. */
  async dispatch(event: string, data: Record<string, unknown> = {}, subject: Subject = {}) {
    return this.policy.evaluate(event, data, subject);
  }

  /** Close the harness session and run `on_session_end`. The stored session stays resumable. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#harness.close();
    await this.policy.evaluate('on_session_end', { reason: this.#ended ? 'denied' : 'closed', resumed: this.resumed });
  }

  async #stored(at: string, input: string, result: TurnResult): Promise<TurnResult> {
    await this.#store?.append(at, input, result);
    return result;
  }
}
