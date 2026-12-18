import type { HarnessSession, HarnessTurn, SessionPlan, TokenUsage } from './adapter.ts';
import { MediaError, SessionDeniedError } from './errors.ts';
import { ModelError, type ModelErrorClass, type ModelFallback, type ModelSwitch } from './fallback.ts';
import { LimitExceededError, type LimitCap, type SessionMeter, type Usage } from './limits.ts';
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
      /** The model family that answered (§5.6), when the adapter reports it. */
      model?: string;
      /** Model switches made during the turn, when there were any. */
      switches?: ModelSwitch[];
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
      counters: Usage;
    }
  /** A `before_turn` guard denied the input; the harness never saw it. */
  | { status: 'denied'; event: 'before_turn'; reason: string; ended: boolean }
  /**
   * A `before_response` guard withheld the response, or (`io`) it had a part outside `io.output`.
   * What the harness reported it cost is kept: it was still spent.
   */
  | { status: 'withheld'; event: 'before_response' | 'io'; reason: string; ended: boolean; counters: Usage; costUsd?: number; usage?: TokenUsage }
  /** A limit ended the turn (§7.5): `reason` is `limit-exceeded: <limit>`. */
  | { status: 'limit-exceeded'; limit: LimitCap; reason: string; ended: boolean; counters: Usage }
  /** The model failed and fallback (§5.6) could not recover. */
  | { status: 'failed'; error: ModelErrorClass; reason: string; ended: boolean; counters: Usage; switches?: ModelSwitch[] };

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
  /** The generation the store's `create` (or `load`, when resumed) returned for this session: appendTurn is refused once a delete and re-create under the same id gives it a new one. */
  generation: string;
}

/** Where one session's finished turns go: its store, filled secrets replaced by their placeholders and the host's redaction applied. */
export class TurnStore {
  readonly #id: string;
  readonly #generation: string;
  readonly #runtime: SessionRuntime;
  #turns: number;

  constructor(id: string, runtime: SessionRuntime) {
    this.#id = id;
    this.#generation = runtime.generation;
    this.#runtime = runtime;
    this.#turns = runtime.turns;
  }

  /**
   * Append a finished turn, with what it recorded, the memories it wrote and the session's
   * counters after it (so a resumed session keeps its budget, §7.5). A store failure fails the turn.
   */
  async append(at: string, input: string, result: TurnResult, counters?: Usage): Promise<void> {
    const runtime = this.#runtime;
    const { toolCalls, events } = runtime.recorder.take();
    let turn: TurnRecord = { version: 1, index: this.#turns, at, input, status: result.status, ended: result.ended, toolCalls, events };
    if (result.status === 'ok') turn.output = result.text;
    else turn.reason = result.reason;
    const written = runtime.sources.drainWrites();
    if (written.length > 0) turn.memoryWrites = written;
    // A withheld or invalid response was still paid for; a denied or limit-refused turn never reached the harness.
    if ('costUsd' in result && result.costUsd !== undefined) turn.costUsd = result.costUsd;
    const after = counters ?? ('counters' in result ? result.counters : undefined);
    if (after) turn.counters = after;
    turn = redactSecrets(turn, runtime.filled);
    if (runtime.redact) turn = await runtime.redact(turn);
    await runtime.store.appendTurn(this.#id, this.#generation, turn);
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

/** Harness work under the session's limits: its value, or the turn result a limit or a model failure ends it with. */
type Ran<T> = { value: T; result?: undefined } | { result: TurnResult };

export class AgentSession {
  readonly id: string;
  readonly policy: Policy;
  readonly #harness: HarnessSession;
  readonly #meter: SessionMeter;
  readonly #fallback: ModelFallback;
  readonly #runtime: SessionRuntime | undefined;
  readonly #store: TurnStore | undefined;
  readonly #output: SessionOutput | undefined;
  readonly #rules: TurnRules;
  #ended: 'denied' | 'limit-exceeded' | undefined;
  #closed = false;
  #answers = 0;

  constructor(
    id: string,
    policy: Policy,
    harness: HarnessSession,
    meter: SessionMeter,
    fallback: ModelFallback,
    runtime?: SessionRuntime,
    output?: SessionOutput,
    rules: TurnRules = TEXT_ONLY,
  ) {
    this.id = id;
    this.policy = policy;
    this.#harness = harness;
    this.#meter = meter;
    this.#fallback = fallback;
    this.#runtime = runtime;
    this.#store = runtime ? new TurnStore(id, runtime) : undefined;
    this.#output = output;
    this.#rules = rules;
  }

  /** True once an `after_turn` guard has denied, or a limit ended the session: no further turns run. */
  get ended(): boolean {
    return this.#ended !== undefined;
  }

  /** Whether this session was resumed from its store rather than started. */
  get resumed(): boolean {
    return this.#runtime?.resumed ?? false;
  }

  /** The session's counters (§7.5). */
  get counters(): Usage {
    return this.#meter.counters;
  }

  /** The model family in use, and every switch so far (§5.6). */
  get model(): { family: string | undefined; switches: ModelSwitch[] } {
    return { family: this.#fallback.current, switches: [...this.#fallback.switches] };
  }

  /**
   * Process one user turn through the limits, `before_turn`, automatic recall, the harness (and,
   * for a declared output, its validation and retries), `before_response` and `after_turn`, then
   * `write: auto` memories, and store the turn (its text: file parts are not stored). A part
   * outside `io.input` throws `MediaError` before anything runs (agent/v1 §5.5).
   */
  async turn(input: TurnInput, options: { signal?: AbortSignal } = {}): Promise<TurnResult> {
    if (this.#ended || this.#closed) throw new SessionDeniedError('after_turn', 'the session has ended');
    const where = 'turn input (io.input)';
    let parts = normaliseInput(input);
    const refused = checkParts(this.#rules.io.input, parts, where);
    if (refused.length > 0) throw new MediaError(refused);
    const at = new Date().toISOString();
    const text = textOf(parts);
    try {
      await this.#meter.beginTurn();
    } catch (error) {
      // A turn a limit refuses is stored like a denied one: the harness never saw it.
      if (error instanceof LimitExceededError) return this.#stored(at, text, this.#limited(error));
      throw error;
    }
    this.#fallback.beginTurn();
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
    const preamble = sources ? await sources.preamble(text) : '';
    const sentParts = parts;
    const first = await this.#run((signal) => this.#send(sentParts, text, preamble, signal), options.signal);
    if (first.result) return this.#stored(at, text, first.result);
    const turn = first.value;
    let responseParts: Part[] = turn.parts ?? [{ type: 'text', text: turn.text }];
    let costUsd = turn.costUsd;
    const usage = turn.usage;
    const outside = checkParts(this.#rules.io.output, responseParts, 'response (io.output)');
    if (outside.length > 0) return this.#withheldIo(at, text, outside, costUsd, usage);

    let shaped: Awaited<ReturnType<typeof answer>> = { text: textOf(responseParts) };
    if (this.#output) {
      // The declared output's retries (§5.4) run under the same wall-clock limits as the turn.
      const output = this.#output;
      const ran = await this.#run(() => produce(output, this.#harness, turn), options.signal);
      if (ran.result) return this.#stored(at, text, ran.result);
      const produced = ran.value;
      costUsd = produced.costUsd;
      if (produced.errors.length > 0) {
        this.#settle(costUsd, usage);
        const reason = `the answer did not match the declared output after ${output.spec.retries + 1} attempt${output.spec.retries ? 's' : ''}: ${produced.errors.join('; ')}`;
        const invalid: TurnResult = { status: 'invalid', event: 'output', code: 'output-invalid', reason, errors: produced.errors, ended: this.ended, ...this.#spent(costUsd, usage), counters: this.#meter.counters };
        return this.#stored(at, text, invalid);
      }
      const finalParts = produced.parts ?? [{ type: 'text', text: produced.text }];
      const outsideFinal = checkParts(this.#rules.io.output, finalParts, 'response (io.output)');
      if (outsideFinal.length > 0) return this.#withheldIo(at, text, outsideFinal, costUsd, usage);
      shaped = await answer(output.spec, produced, this.policy, text, `${this.id}:ui:${++this.#answers}`);
      // The declared output's text stands in for the text parts; any files the accepted turn carried stay.
      responseParts = [{ type: 'text', text: shaped.text }, ...fileParts(finalParts)];
    }
    this.#settle(costUsd, usage);
    const responseText = shaped.text;
    const extra = { ...(shaped.output !== undefined ? { output: shaped.output } : {}), ...(shaped.ui ? { ui: shaped.ui } : {}) };
    const out = mediaOf(responseParts);
    const response = await this.policy.evaluate('before_response', { input: text, response: responseText, ...extra, ...out.data }, out.media ? { media: out.media } : {});
    await this.#afterTurn(text, response.verdict === 'allow' ? responseText : undefined, costUsd, usage);
    if (response.verdict === 'deny') {
      const withheld: TurnResult = { status: 'withheld', event: 'before_response', reason: response.reason ?? 'withheld', ended: this.ended, counters: this.#meter.counters, ...this.#spent(costUsd, usage) };
      return this.#stored(at, text, withheld);
    }
    await sources?.extract(text, responseText);
    const switches = this.#fallback.turnSwitches;
    return this.#stored(at, text, {
      status: 'ok',
      text: responseText,
      parts: responseParts,
      ended: this.ended,
      ...this.#spent(costUsd, usage),
      ...extra,
      ...(shaped.uiWithheld !== undefined ? { uiWithheld: shaped.uiWithheld } : {}),
      counters: this.#meter.counters,
      ...(this.#fallback.current !== undefined ? { model: this.#fallback.current } : {}),
      ...(switches.length > 0 ? { switches } : {}),
    });
  }

  /** Run harness work under the wall-clock limits; a tripped limit or an unrecovered model failure ends the turn. */
  async #run<T>(work: (signal: AbortSignal) => Promise<T>, external: AbortSignal | undefined): Promise<Ran<T>> {
    let value: T;
    try {
      value = await this.#meter.run(work, external);
    } catch (error) {
      if (this.#meter.tripped) return { result: this.#limited(this.#meter.tripped) };
      if (error instanceof LimitExceededError) return { result: this.#limited(error) };
      if (error instanceof ModelError) return { result: this.#failed(error) };
      throw error;
    }
    // A harness that swallowed a limit's error still ends the turn with it.
    if (this.#meter.tripped) return { result: this.#limited(this.#meter.tripped) };
    return { value };
  }

  /** Send the turn: text alone, or (with file parts) its parts. `preamble` (recall) goes ahead of the text; other parts keep their order. */
  #send(parts: Part[], text: string, preamble: string, signal: AbortSignal): Promise<HarnessTurn> {
    if (fileParts(parts).length === 0) return this.#harness.send(preamble ? `${preamble}\n\n${text}` : text, { signal });
    if (!this.#harness.sendParts) throw new MediaError([`${this.#rules.harness}: this harness session cannot take file parts (no sendParts)`]);
    return this.#harness.sendParts(preamble ? [{ type: 'text', text: preamble }, ...parts] : parts, { signal });
  }

  #spent(costUsd: number | undefined, usage: TokenUsage | undefined) {
    return { ...(costUsd !== undefined ? { costUsd } : {}), ...(usage !== undefined ? { usage } : {}) };
  }

  /** Count what the turn's calls reported that per-call reports did not already. */
  #settle(costUsd: number | undefined, usage: TokenUsage | undefined): void {
    this.#meter.settleTurn({ inputTokens: usage?.inputTokens, outputTokens: usage?.outputTokens, costUsd });
  }

  /** A response with a part outside `io.output`: withheld, after `after_turn` has run. */
  async #withheldIo(at: string, input: string, outside: string[], costUsd: number | undefined, usage: TokenUsage | undefined): Promise<TurnResult> {
    this.#settle(costUsd, usage);
    await this.#afterTurn(input, undefined, costUsd, usage);
    return this.#stored(at, input, { status: 'withheld', event: 'io', reason: outside.join('; '), ended: this.ended, counters: this.#meter.counters, ...this.#spent(costUsd, usage) });
  }

  async #afterTurn(input: string, response: string | undefined, costUsd?: number, usage?: TokenUsage): Promise<void> {
    const after = await this.policy.evaluate('after_turn', { input, response, ...this.#spent(costUsd, usage) });
    if (after.verdict === 'deny') this.#ended = 'denied';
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
  async dispatch(event: string, data: Record<string, unknown> = {}, subject: Subject = {}) {
    return this.policy.evaluate(event, data, subject);
  }

  /** Close the harness session and run `on_session_end`. The stored session stays resumable unless it ended. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#harness.close();
    await this.policy.evaluate('on_session_end', { reason: this.#ended ?? 'closed', counters: this.#meter.counters, resumed: this.resumed });
  }

  /** Store the finished turn, with the session's counters after it, and return it. */
  async #stored(at: string, input: string, result: TurnResult): Promise<TurnResult> {
    await this.#store?.append(at, input, result, this.#meter.counters);
    return result;
  }
}
