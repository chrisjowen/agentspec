import type { HarnessSession, HarnessTurn, TokenUsage } from './adapter.ts';
import { SessionDeniedError } from './errors.ts';
import { ModelError, type ModelErrorClass, type ModelFallback, type ModelSwitch } from './fallback.ts';
import { LimitExceededError, type LimitCap, type SessionMeter, type Usage } from './limits.ts';
import { answer, produce, type Produced, type SessionOutput } from './output.ts';
import type { Policy } from './policy.ts';
import type { UiEvent } from './ui.ts';

export type TurnResult =
  | {
      status: 'ok';
      text: string;
      ended: boolean;
      costUsd?: number;
      /** The model and tokens the turn used, when the harness reports them. Telemetry and run tracking read it. */
      usage?: TokenUsage;
      /** The answer's validated value, for an agent that declares an `output` (§5.4): typed JSON, or a ui@1 component tree. */
      output?: unknown;
      /** For kind ui: the tree as the `ui` stream event, next to its text fallback. */
      ui?: UiEvent;
      /** For kind ui: why an `after_ui` guard withheld the tree; `text` carries the fallback instead. */
      uiWithheld?: string;
      /** The session's counters after the turn (§7.5). */
      counters: Usage;
      /** The model family that answered (§5.5), when the adapter reports it. */
      model?: string;
      /** Model switches made during the turn, when there were any. */
      switches?: ModelSwitch[];
    }
  /** The answer did not match the declared output after every retry; nothing of it is delivered. */
  | {
      status: 'invalid';
      event: 'output';
      code: 'output-invalid';
      reason: string;
      errors: string[];
      ended: boolean;
      costUsd?: number;
      usage?: TokenUsage;
      counters: Usage;
    }
  /** A `before_turn` guard denied the input; the harness never saw it. */
  | { status: 'denied'; event: 'before_turn'; reason: string; ended: boolean }
  /** A `before_response` guard withheld the response; `costUsd` is what the call cost regardless. */
  | { status: 'withheld'; event: 'before_response'; reason: string; ended: boolean; counters: Usage; costUsd?: number }
  /** A limit ended the turn (§7.5): `reason` is `limit-exceeded: <limit>`. */
  | { status: 'limit-exceeded'; limit: LimitCap; reason: string; ended: boolean; counters: Usage }
  /** The model failed and fallback (§5.5) could not recover. */
  | { status: 'failed'; error: ModelErrorClass; reason: string; ended: boolean; counters: Usage; switches?: ModelSwitch[] };

export class AgentSession {
  readonly id: string;
  readonly policy: Policy;
  readonly #harness: HarnessSession;
  readonly #meter: SessionMeter;
  readonly #fallback: ModelFallback;
  readonly #output: SessionOutput | undefined;
  #ended: 'denied' | 'limit-exceeded' | undefined;
  #closed = false;
  #answers = 0;

  constructor(id: string, policy: Policy, harness: HarnessSession, meter: SessionMeter, fallback: ModelFallback, output?: SessionOutput) {
    this.id = id;
    this.policy = policy;
    this.#harness = harness;
    this.#meter = meter;
    this.#fallback = fallback;
    this.#output = output;
  }

  /** True once an `after_turn` guard has denied, or a limit ended the session: no further turns run. */
  get ended(): boolean {
    return this.#ended !== undefined;
  }

  /** The session's counters (§7.5). */
  get counters(): Usage {
    return this.#meter.counters;
  }

  /** The model family in use, and every switch so far (§5.5). */
  get model(): { family: string | undefined; switches: ModelSwitch[] } {
    return { family: this.#fallback.current, switches: [...this.#fallback.switches] };
  }

  /** Process one user turn through the limits, `before_turn`, the harness, `before_response` and `after_turn`. */
  async turn(input: string, options: { signal?: AbortSignal } = {}): Promise<TurnResult> {
    if (this.#ended || this.#closed) throw new SessionDeniedError('after_turn', 'the session has ended');
    try {
      await this.#meter.beginTurn();
    } catch (error) {
      if (error instanceof LimitExceededError) return this.#limited(error);
      throw error;
    }
    this.#fallback.beginTurn();
    const before = await this.policy.evaluate('before_turn', { input });
    if (before.verdict === 'deny') return { status: 'denied', event: 'before_turn', reason: before.reason ?? 'denied', ended: false };

    let turn: HarnessTurn;
    let produced: Produced | undefined;
    try {
      // The declared output's retries (§5.4) run under the same wall-clock limits as the turn.
      ({ turn, produced } = await this.#meter.run(async (signal) => {
        const first = await this.#harness.send(input, { signal });
        return { turn: first, produced: this.#output ? await produce(this.#output, this.#harness, first) : undefined };
      }, options.signal));
    } catch (error) {
      if (this.#meter.tripped) return this.#limited(this.#meter.tripped);
      if (error instanceof LimitExceededError) return this.#limited(error);
      if (error instanceof ModelError) return this.#failed(error);
      throw error;
    }
    // A harness that swallowed a limit's error still ends the turn with it.
    if (this.#meter.tripped) return this.#limited(this.#meter.tripped);
    const costUsd = produced ? produced.costUsd : turn.costUsd;
    const usage = turn.usage;
    this.#meter.settleTurn({ inputTokens: usage?.inputTokens, outputTokens: usage?.outputTokens, costUsd });
    const spent = { ...(costUsd !== undefined ? { costUsd } : {}), ...(usage !== undefined ? { usage } : {}) };
    let shaped: Awaited<ReturnType<typeof answer>> = { text: turn.text };
    if (this.#output && produced) {
      if (produced.errors.length > 0) {
        const reason = `the answer did not match the declared output after ${this.#output.spec.retries + 1} attempt${this.#output.spec.retries ? 's' : ''}: ${produced.errors.join('; ')}`;
        return { status: 'invalid', event: 'output', code: 'output-invalid', reason, errors: produced.errors, ended: this.ended, ...spent, counters: this.#meter.counters };
      }
      shaped = await answer(this.#output.spec, produced, this.policy, input, `${this.id}:ui:${++this.#answers}`);
    }
    const { text } = shaped;
    const extra = { ...(shaped.output !== undefined ? { output: shaped.output } : {}), ...(shaped.ui ? { ui: shaped.ui } : {}) };
    const response = await this.policy.evaluate('before_response', { input, response: text, ...extra });
    const after = await this.policy.evaluate('after_turn', { input, response: response.verdict === 'allow' ? text : undefined, ...spent });
    if (after.verdict === 'deny') this.#ended = 'denied';
    if (response.verdict === 'deny') {
      return { status: 'withheld', event: 'before_response', reason: response.reason ?? 'withheld', ended: this.ended, counters: this.#meter.counters, ...(costUsd !== undefined ? { costUsd } : {}) };
    }
    const switches = this.#fallback.turnSwitches;
    return {
      status: 'ok',
      text,
      ended: this.ended,
      ...spent,
      ...extra,
      ...(shaped.uiWithheld !== undefined ? { uiWithheld: shaped.uiWithheld } : {}),
      counters: this.#meter.counters,
      ...(this.#fallback.current !== undefined ? { model: this.#fallback.current } : {}),
      ...(switches.length > 0 ? { switches } : {}),
    };
  }

  #limited(error: LimitExceededError): TurnResult {
    if (this.#meter.sessionEnded) this.#ended = 'limit-exceeded';
    return { status: 'limit-exceeded', limit: error.limit, reason: error.message, ended: this.ended, counters: this.#meter.counters };
  }

  #failed(error: ModelError): TurnResult {
    const switches = this.#fallback.turnSwitches;
    return { status: 'failed', error: error.errorClass, reason: error.message, ended: this.ended, counters: this.#meter.counters, ...(switches.length > 0 ? { switches } : {}) };
  }

  /** Fire an extension-defined event (the runtime cannot know when those happen). Returns the guards' decision. */
  async dispatch(event: string, data: Record<string, unknown> = {}, subject: { tool?: string; mcp?: string; skill?: string } = {}) {
    return this.policy.evaluate(event, data, subject);
  }

  /** Close the harness session and run `on_session_end`. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#harness.close();
    await this.policy.evaluate('on_session_end', { reason: this.#ended ?? 'closed', counters: this.#meter.counters });
  }
}
