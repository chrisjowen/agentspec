import type { HarnessSession, HarnessTurn, SessionPlan, TokenUsage } from './adapter.ts';
import { MediaError, SessionDeniedError } from './errors.ts';
import { checkParts, fetchParts, fileParts, mediaOf, normaliseInput, textOf, type MediaFetcher, type Part, type TurnInput } from './media.ts';
import type { SessionSources } from './memory/sources.ts';
import { answer, produce, type SessionOutput } from './output.ts';
import type { Policy, Subject } from './policy.ts';
import { redactSecrets, type TurnRecorder } from './sessions/recorder.ts';
import type { SessionStore, TurnRecord } from './sessions/types.ts';
import type { IoSpec } from './types.ts';
import type { UiEvent } from './ui.ts';

export type TurnResult =
  /** `text` is the response's text parts joined; `parts` is the whole response, in order. */
  | {
      status: 'ok';
      text: string;
      parts: Part[];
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
  /**
   * A `before_response` guard withheld the response, or (`io`) it had a part outside `io.output`.
   * What the harness reported it cost is kept: it was still spent.
   */
  | { status: 'withheld'; event: 'before_response' | 'io'; reason: string; ended: boolean; costUsd?: number; usage?: TokenUsage };

/** What a session holds its turns to. */
export interface TurnRules {
  io: IoSpec;
  /** The adapter id, for errors. */
  harness: string;
  fetchMedia?: MediaFetcher | undefined;
}

const TEXT_ONLY: TurnRules = { io: { input: { text: true }, output: { text: true } }, harness: 'harness' };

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
  readonly #rules: TurnRules;
  #ended = false;
  #closed = false;
  #answers = 0;

  constructor(id: string, policy: Policy, harness: HarnessSession, runtime?: SessionRuntime, output?: SessionOutput, rules: TurnRules = TEXT_ONLY) {
    this.id = id;
    this.policy = policy;
    this.#harness = harness;
    this.#runtime = runtime;
    this.#store = runtime ? new TurnStore(id, runtime) : undefined;
    this.#output = output;
    this.#rules = rules;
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
   * `write: auto` memories, and store the turn (its text: file parts are not stored). A part
   * outside `io.input` throws `MediaError` before anything runs (agent/v1 §5.5).
   */
  async turn(input: TurnInput): Promise<TurnResult> {
    if (this.#ended || this.#closed) throw new SessionDeniedError('after_turn', 'the session has ended');
    const where = 'turn input (io.input)';
    let parts = normaliseInput(input);
    const refused = checkParts(this.#rules.io.input, parts, where);
    if (refused.length > 0) throw new MediaError(refused);
    const at = new Date().toISOString();
    const text = textOf(parts);
    const sent = mediaOf(parts);
    const before = await this.policy.evaluate('before_turn', { input: text, ...sent.data }, sent.media ? { media: sent.media } : {});
    if (before.verdict === 'deny') {
      return this.#stored(at, text, { status: 'denied', event: 'before_turn', reason: before.reason ?? 'denied', ended: false });
    }

    // URL parts are fetched only now, after the guards have seen them, and checked again.
    const fetched = await fetchParts(parts, this.#rules.fetchMedia, where);
    if (fetched !== parts) {
      const oversized = checkParts(this.#rules.io.input, fetched, where);
      if (oversized.length > 0) throw new MediaError(oversized);
      parts = fetched;
    }
    const sources = this.#runtime?.sources;
    // What automatic recall finds, and any `write: auto` fact a guard refused last turn, arrive ahead of the input.
    const turn = await this.#send(parts, text, sources ? await sources.preamble(text) : '');
    let responseParts: Part[] = turn.parts ?? [{ type: 'text', text: turn.text }];
    let costUsd = turn.costUsd;
    const usage = turn.usage;
    const outside = checkParts(this.#rules.io.output, responseParts, 'response (io.output)');
    if (outside.length > 0) return this.#ioWithheld(at, text, outside, costUsd, usage);

    let shaped: Awaited<ReturnType<typeof answer>> = { text: textOf(responseParts) };
    if (this.#output) {
      const produced = await produce(this.#output, this.#harness, turn);
      costUsd = produced.costUsd;
      if (produced.errors.length > 0) {
        const retries = this.#output.spec.retries;
        const reason = `the answer did not match the declared output after ${retries + 1} attempt${retries ? 's' : ''}: ${produced.errors.join('; ')}`;
        const spent = { ...(costUsd !== undefined ? { costUsd } : {}), ...(usage !== undefined ? { usage } : {}) };
        return this.#stored(at, text, { status: 'invalid', event: 'output', code: 'output-invalid', reason, errors: produced.errors, ended: this.#ended, ...spent });
      }
      const finalParts = produced.parts ?? [{ type: 'text', text: produced.text }];
      const outsideFinal = checkParts(this.#rules.io.output, finalParts, 'response (io.output)');
      if (outsideFinal.length > 0) return this.#ioWithheld(at, text, outsideFinal, costUsd, usage);
      shaped = await answer(this.#output.spec, produced, this.policy, text, `${this.id}:ui:${++this.#answers}`);
      // The declared output's text stands in for the text parts; any files the accepted turn carried stay.
      responseParts = [{ type: 'text', text: shaped.text }, ...fileParts(finalParts)];
    }
    const response = shaped.text;
    const extra = { ...(shaped.output !== undefined ? { output: shaped.output } : {}), ...(shaped.ui ? { ui: shaped.ui } : {}) };
    const spent = { ...(costUsd !== undefined ? { costUsd } : {}), ...(usage !== undefined ? { usage } : {}) };
    const out = mediaOf(responseParts);
    const verdict = await this.policy.evaluate('before_response', { input: text, response, ...extra, ...out.data }, out.media ? { media: out.media } : {});
    await this.#afterTurn(text, verdict.verdict === 'allow' ? response : undefined, costUsd, usage);
    if (verdict.verdict === 'deny') {
      return this.#stored(at, text, { status: 'withheld', event: 'before_response', reason: verdict.reason ?? 'withheld', ended: this.#ended, ...spent });
    }
    await sources?.extract(text, response);
    const uiWithheld = shaped.uiWithheld !== undefined ? { uiWithheld: shaped.uiWithheld } : {};
    return this.#stored(at, text, { status: 'ok', text: response, parts: responseParts, ended: this.#ended, ...spent, ...extra, ...uiWithheld });
  }

  /** Send the turn: text alone, or (with file parts) its parts. `preamble` (recall) goes ahead of the text; other parts keep their order. */
  #send(parts: Part[], text: string, preamble: string): Promise<HarnessTurn> {
    if (fileParts(parts).length === 0) return this.#harness.send(preamble ? `${preamble}\n\n${text}` : text);
    if (!this.#harness.sendParts) throw new MediaError([`${this.#rules.harness}: this harness session cannot take file parts (no sendParts)`]);
    return this.#harness.sendParts(preamble ? [{ type: 'text', text: preamble }, ...parts] : parts);
  }

  /** A response with a part outside `io.output`: withheld, after `after_turn` has run. */
  async #ioWithheld(at: string, input: string, problems: string[], costUsd?: number, usage?: TokenUsage): Promise<TurnResult> {
    await this.#afterTurn(input, undefined, costUsd, usage);
    const spent = { ...(costUsd !== undefined ? { costUsd } : {}), ...(usage !== undefined ? { usage } : {}) };
    return this.#stored(at, input, { status: 'withheld', event: 'io', reason: problems.join('; '), ended: this.#ended, ...spent });
  }

  async #afterTurn(input: string, response: string | undefined, costUsd?: number, usage?: TokenUsage): Promise<void> {
    const spent = { ...(costUsd !== undefined ? { costUsd } : {}), ...(usage !== undefined ? { usage } : {}) };
    const after = await this.policy.evaluate('after_turn', { input, response, ...spent });
    if (after.verdict === 'deny') this.#ended = true;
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
