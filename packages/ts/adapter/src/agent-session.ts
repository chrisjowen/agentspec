import type { HarnessSession, HarnessTurn, TokenUsage } from './adapter.ts';
import { MediaError, SessionDeniedError } from './errors.ts';
import { checkParts, fetchParts, fileParts, mediaOf, normaliseInput, textOf, type MediaFetcher, type Part, type TurnInput } from './media.ts';
import { answer, produce, type SessionOutput } from './output.ts';
import type { Policy } from './policy.ts';
import type { TurnResult } from './runtime.ts';
import type { IoSpec } from './types.ts';

/** What a session holds its turns to. */
export interface TurnRules {
  io: IoSpec;
  /** The adapter id, for errors. */
  harness: string;
  fetchMedia?: MediaFetcher | undefined;
}

export class AgentSession {
  readonly id: string;
  readonly policy: Policy;
  readonly #harness: HarnessSession;
  readonly #output: SessionOutput | undefined;
  #ended = false;
  #closed = false;
  #answers = 0;

  readonly #rules: TurnRules;

  constructor(
    id: string,
    policy: Policy,
    harness: HarnessSession,
    output?: SessionOutput,
    rules: TurnRules = { io: { input: { text: true }, output: { text: true } }, harness: 'harness' },
  ) {
    this.id = id;
    this.policy = policy;
    this.#harness = harness;
    this.#output = output;
    this.#rules = rules;
  }

  /** True once an `after_turn` guard has denied: no further turns run. */
  get ended(): boolean {
    return this.#ended;
  }

  /**
   * Process one user turn through `before_turn`, the harness, `before_response` and `after_turn`.
   * A part outside `io.input` throws `MediaError` before anything runs (agent/v1 §5.5).
   */
  async turn(input: TurnInput): Promise<TurnResult> {
    if (this.#ended || this.#closed) throw new SessionDeniedError('after_turn', 'the session has ended');
    const where = 'turn input (io.input)';
    let parts = normaliseInput(input);
    const refused = checkParts(this.#rules.io.input, parts, where);
    if (refused.length > 0) throw new MediaError(refused);
    const text = textOf(parts);
    const sent = mediaOf(parts);
    const before = await this.policy.evaluate('before_turn', { input: text, ...sent.data }, sent.media ? { media: sent.media } : {});
    if (before.verdict === 'deny') return { status: 'denied', event: 'before_turn', reason: before.reason ?? 'denied', ended: false };

    // URL parts are fetched only now, after the guards have seen them, and checked again.
    const fetched = await fetchParts(parts, this.#rules.fetchMedia, where);
    if (fetched !== parts) {
      const oversized = checkParts(this.#rules.io.input, fetched, where);
      if (oversized.length > 0) throw new MediaError(oversized);
      parts = fetched;
    }
    const turn = fileParts(parts).length > 0 ? await this.#sendParts(parts) : await this.#harness.send(text);
    let responseParts: Part[] = turn.parts ?? [{ type: 'text', text: turn.text }];
    const outside = checkParts(this.#rules.io.output, responseParts, 'response (io.output)');
    if (outside.length > 0) {
      await this.#afterTurn(text, undefined, turn.costUsd, turn.usage);
      return { status: 'withheld', event: 'io', reason: outside.join('; '), ended: this.#ended };
    }

    let shaped: Awaited<ReturnType<typeof answer>> = { text: textOf(responseParts) };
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
      const finalParts = produced.parts ?? [{ type: 'text', text: produced.text }];
      const outsideFinal = checkParts(this.#rules.io.output, finalParts, 'response (io.output)');
      if (outsideFinal.length > 0) {
        await this.#afterTurn(text, undefined, costUsd, usage);
        return { status: 'withheld', event: 'io', reason: outsideFinal.join('; '), ended: this.#ended };
      }
      shaped = await answer(this.#output.spec, produced, this.policy, text, `${this.id}:ui:${++this.#answers}`);
      // The declared output's text stands in for the text parts; any files the accepted turn carried stay.
      responseParts = [{ type: 'text', text: shaped.text }, ...fileParts(finalParts)];
    }
    const responseText = shaped.text;
    const extra = { ...(shaped.output !== undefined ? { output: shaped.output } : {}), ...(shaped.ui ? { ui: shaped.ui } : {}) };
    const spent = { ...(costUsd !== undefined ? { costUsd } : {}), ...(usage !== undefined ? { usage } : {}) };
    const out = mediaOf(responseParts);
    const response = await this.policy.evaluate('before_response', { input: text, response: responseText, ...extra, ...out.data }, out.media ? { media: out.media } : {});
    await this.#afterTurn(text, response.verdict === 'allow' ? responseText : undefined, costUsd, usage);
    if (response.verdict === 'deny') {
      return { status: 'withheld', event: 'before_response', reason: response.reason ?? 'withheld', ended: this.#ended };
    }
    return {
      status: 'ok',
      text: responseText,
      parts: responseParts,
      ended: this.#ended,
      ...spent,
      ...extra,
      ...(shaped.uiWithheld !== undefined ? { uiWithheld: shaped.uiWithheld } : {}),
    };
  }

  async #afterTurn(input: string, response: string | undefined, costUsd?: number, usage?: TokenUsage): Promise<void> {
    const spent = { ...(costUsd !== undefined ? { costUsd } : {}), ...(usage !== undefined ? { usage } : {}) };
    const after = await this.policy.evaluate('after_turn', { input, response, ...spent });
    if (after.verdict === 'deny') this.#ended = true;
  }

  #sendParts(parts: Part[]): Promise<HarnessTurn> {
    if (!this.#harness.sendParts) throw new MediaError([`${this.#rules.harness}: this harness session cannot take file parts (no sendParts)`]);
    return this.#harness.sendParts(parts);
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
