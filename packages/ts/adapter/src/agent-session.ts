import type { HarnessSession } from './adapter.ts';
import { SessionDeniedError } from './errors.ts';
import { answer, produce, type SessionOutput } from './output.ts';
import type { Policy } from './policy.ts';
import type { TurnResult } from './runtime.ts';

/**
 * One running session of an agent: each user turn through `before_turn`, the harness, its declared
 * output (§5.4), `before_response` and `after_turn`, and `on_session_end` when it closes.
 */
export class AgentSession {
  readonly id: string;
  readonly policy: Policy;
  readonly #harness: HarnessSession;
  readonly #output: SessionOutput | undefined;
  #ended = false;
  #closed = false;
  #answers = 0;

  constructor(id: string, policy: Policy, harness: HarnessSession, output?: SessionOutput) {
    this.id = id;
    this.policy = policy;
    this.#harness = harness;
    this.#output = output;
  }

  /** True once an `after_turn` guard has denied: no further turns run. */
  get ended(): boolean {
    return this.#ended;
  }

  /** Process one user turn through `before_turn`, the harness, `before_response` and `after_turn`. */
  async turn(input: string): Promise<TurnResult> {
    if (this.#ended || this.#closed) throw new SessionDeniedError('after_turn', 'the session has ended');
    const before = await this.policy.evaluate('before_turn', { input });
    if (before.verdict === 'deny') return { status: 'denied', event: 'before_turn', reason: before.reason ?? 'denied', ended: false };

    const turn = await this.#harness.send(input);
    let shaped: Awaited<ReturnType<typeof answer>> = { text: turn.text };
    let costUsd = turn.costUsd;
    const usage = turn.usage;
    if (this.#output) {
      const produced = await produce(this.#output, this.#harness, turn);
      costUsd = produced.costUsd;
      if (produced.errors.length > 0) {
        const reason = `the answer did not match the declared output after ${this.#output.spec.retries + 1} attempt${this.#output.spec.retries ? 's' : ''}: ${produced.errors.join('; ')}`;
        return {
          status: 'invalid',
          event: 'output',
          code: 'output-invalid',
          reason,
          errors: produced.errors,
          ended: this.#ended,
          ...(costUsd !== undefined ? { costUsd } : {}),
          ...(usage !== undefined ? { usage } : {}),
        };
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
      return { status: 'withheld', event: 'before_response', reason: response.reason ?? 'withheld', ended: this.#ended };
    }
    return {
      status: 'ok',
      text,
      ended: this.#ended,
      ...spent,
      ...extra,
      ...(shaped.uiWithheld !== undefined ? { uiWithheld: shaped.uiWithheld } : {}),
    };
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
    await this.policy.evaluate('on_session_end', { reason: this.#ended ? 'denied' : 'closed' });
  }
}
