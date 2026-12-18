import type { HarnessSession, TokenUsage } from './adapter.ts';
import { SessionDeniedError } from './errors.ts';
import type { SessionSources } from './memory/sources.ts';
import type { Policy, Subject } from './policy.ts';
import { redactSecrets, type TurnRecorder } from './sessions/recorder.ts';
import type { SessionStore, TurnRecord } from './sessions/types.ts';

export type TurnResult =
  | { status: 'ok'; text: string; ended: boolean; costUsd?: number; usage?: TokenUsage }
  /** A `before_turn` guard denied the input; the harness never saw it. */
  | { status: 'denied'; event: 'before_turn'; reason: string; ended: boolean }
  /** A `before_response` guard withheld the response. */
  | { status: 'withheld'; event: 'before_response'; reason: string; ended: boolean };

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

export class AgentSession {
  readonly id: string;
  readonly policy: Policy;
  readonly #harness: HarnessSession;
  readonly #runtime: SessionRuntime | undefined;
  #turns: number;
  #ended = false;
  #closed = false;

  constructor(id: string, policy: Policy, harness: HarnessSession, runtime?: SessionRuntime) {
    this.id = id;
    this.policy = policy;
    this.#harness = harness;
    this.#runtime = runtime;
    this.#turns = runtime?.turns ?? 0;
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
   * Process one user turn through `before_turn`, automatic recall, the harness,
   * `before_response` and `after_turn`, then `write: auto` memories, and store the turn.
   */
  async turn(input: string): Promise<TurnResult> {
    if (this.#ended || this.#closed) throw new SessionDeniedError('after_turn', 'the session has ended');
    const at = new Date().toISOString();
    const before = await this.policy.evaluate('before_turn', { input });
    if (before.verdict === 'deny') {
      return this.#store(at, input, { status: 'denied', event: 'before_turn', reason: before.reason ?? 'denied', ended: false });
    }

    const sources = this.#runtime?.sources;
    const prompt = sources?.recallsAutomatically ? await sources.augment(input) : input;
    const { text, costUsd, usage } = await this.#harness.send(prompt);
    const response = await this.policy.evaluate('before_response', { input, response: text });
    const spent = { ...(costUsd !== undefined ? { costUsd } : {}), ...(usage !== undefined ? { usage } : {}) };
    const after = await this.policy.evaluate('after_turn', { input, response: response.verdict === 'allow' ? text : undefined, ...spent });
    if (after.verdict === 'deny') this.#ended = true;
    if (response.verdict === 'deny') {
      return this.#store(at, input, { status: 'withheld', event: 'before_response', reason: response.reason ?? 'withheld', ended: this.#ended });
    }
    await sources?.extract(input, text);
    return this.#store(at, input, { status: 'ok', text, ended: this.#ended, ...spent });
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

  /** Append the finished turn to the store, filled secrets replaced by their placeholders. A store failure fails the turn. */
  async #store(at: string, input: string, result: TurnResult): Promise<TurnResult> {
    const runtime = this.#runtime;
    if (!runtime) return result;
    const { toolCalls, events } = runtime.recorder.take();
    let turn: TurnRecord = { version: 1, index: this.#turns, at, input, status: result.status, ended: result.ended, toolCalls, events };
    if (result.status === 'ok') turn.output = result.text;
    else turn.reason = result.reason;
    const written = runtime.sources.drainWrites();
    if (written.length > 0) turn.memoryWrites = written;
    if (result.status === 'ok' && result.costUsd !== undefined) turn.costUsd = result.costUsd;
    turn = redactSecrets(turn, runtime.filled);
    if (runtime.redact) turn = await runtime.redact(turn);
    await runtime.store.appendTurn(this.id, turn);
    this.#turns += 1;
    return result;
  }
}
