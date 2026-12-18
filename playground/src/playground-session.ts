import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  CrewLimitError,
  MediaError,
  SessionDeniedError,
  type Agent,
  type AgentSession,
  type Crew,
  type CrewEvent,
  type FilePart,
  type HandlerRegistry,
  type HumanChannel,
  type PolicyTrace,
  type UiEvent,
} from '@crewcompose/adapter';
import { registerKest } from '@crewcompose/kest';
import { findStarter, type Catalogue, type StarterView } from './catalogue.ts';
import type { HarnessId } from './harness.ts';
import type { KestSidecar } from './kest.ts';
import { replyParts, turnInput } from './media.ts';
import type { PlaygroundModel } from './models.ts';
import type { Usage } from './proxy.ts';
import { LIMITS, RequestError } from './sandbox.ts';
import type { ServiceOptions, StreamEvent } from './session-types.ts';

const clip = (value: unknown, depth = 0): unknown => {
  if (typeof value === 'string') return value.length > 4000 ? `${value.slice(0, 4000)}… [${value.length - 4000} more characters]` : value;
  if (depth > 6 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => clip(v, depth + 1));
  return Object.fromEntries(Object.entries(value).slice(0, 50).map(([k, v]) => [k, clip(v, depth + 1)]));
};

/** One visitor's session: an agent (with its open harness session) or a crew, and its streams. */
export class PlaygroundSession {
  readonly id: string;
  readonly harness: HarnessId;
  readonly #root: string;
  readonly #options: ServiceOptions;
  readonly #tokens: string[] = [];
  readonly #asks = new Map<string, (approved: boolean) => void>();
  #kind: 'agent' | 'crew' | undefined;
  #agent: Agent | undefined;
  #crew: Crew | undefined;
  #catalogue: Catalogue | undefined;
  #agentSession: AgentSession | undefined;
  #emit: ((event: StreamEvent) => void) | undefined;
  #turns = 0;
  #searches = 0;
  #closed = false;
  #kest: KestSidecar | undefined;
  #releaseKest: (() => void) | undefined;
  busy = false;
  lastUsed: number;
  spentUsd = 0;

  constructor(id: string, harness: HarnessId, root: string, options: ServiceOptions) {
    this.id = id;
    this.harness = harness;
    this.#root = root;
    this.#options = options;
    this.lastUsed = (options.now ?? Date.now)();
  }

  attach(kind: 'agent' | 'crew', agent: Agent | undefined, crew: Crew | undefined, catalogue?: Catalogue): void {
    this.#kind = kind;
    this.#agent = agent;
    this.#crew = crew;
    this.#catalogue = catalogue;
  }

  /** The catalogue metadata the session was opened with (title, tags, starter prompts). */
  get catalogue(): Catalogue | undefined {
    return this.#catalogue;
  }

  /**
   * A starter prompt of this session's agent or crew, by `id` or index, in the session's locale.
   * It runs as an ordinary turn: every guard sees it, and its params are validated when the
   * agent's session starts.
   */
  starter(ref: unknown): StarterView {
    return findStarter(this.#catalogue, ref);
  }

  get kind(): 'agent' | 'crew' | undefined {
    return this.#kind;
  }

  /** Called once, when the session closes, to release the Kest slot `create()` reserved for it. */
  onKestRelease(release: () => void): void {
    this.#releaseKest = release;
  }

  /** Give the session its Kest sidecar: the kest handlers call it, and each signed entry shows in the stream. */
  useKest(sidecar: KestSidecar, handlers: HandlerRegistry): void {
    this.#kest = sidecar;
    sidecar.client.onEntry = (entry) => this.emit({ type: 'kest', at: Date.now(), ...entry });
    registerKest(handlers, sidecar.client);
  }

  /** Each lineage the turn signed into, with its verification: every Merkle link and every signature. */
  async #reportLineages(emit: (event: StreamEvent) => void): Promise<void> {
    const client = this.#kest?.client;
    if (!client) return;
    for (const key of client.lineages) {
      try {
        const [lineage, verified, signer] = await Promise.all([client.lineage(key), client.verify(key), client.health()]);
        emit({
          type: 'kest-lineage',
          at: Date.now(),
          lineage: key,
          entries: lineage.entries.length,
          chainTip: lineage.chain_tip,
          trust: lineage.trust_score,
          taints: lineage.taints,
          signer: signer.principal,
          verified: verified.ok,
          ...(verified.ok ? {} : { error: verified.error }),
        });
      } catch (error) {
        emit({ type: 'error', at: Date.now(), message: `Kest lineage ${key}: ${(error as Error).message}` });
      }
    }
    client.lineages.clear();
  }

  touch(): void {
    this.lastUsed = (this.#options.now ?? Date.now)();
  }

  /** A proxy token for this session's harnesses: calls are metered to the session. */
  token(model: PlaygroundModel): string {
    const token = this.#options.proxy.register({ model, onUsage: (usage) => this.#used(usage) });
    this.#tokens.push(token);
    return token;
  }

  #used(usage: Usage): void {
    this.spentUsd += usage.costUsd;
    this.emit({ type: 'model', at: Date.now(), ...usage, sessionUsd: this.spentUsd });
  }

  emit(event: StreamEvent): void {
    this.#emit?.(event);
  }

  /** Counts a web search, or says why the turn has had its share. */
  searchAllowed(): string | undefined {
    if (this.#searches >= LIMITS.searchesPerTurn) return `the playground allows ${LIMITS.searchesPerTurn} web searches per turn; answer from what you have found`;
    this.#searches++;
    return undefined;
  }

  /** Reports every evaluated event to the current turn's stream. */
  observer(): (trace: PolicyTrace) => void {
    return (trace) => {
      const e = trace.event;
      this.emit({
        type: 'event',
        at: Date.now(),
        agent: e.session.agent,
        session: e.session.id,
        name: e.name,
        ...(e.tool !== undefined ? { tool: e.tool } : {}),
        ...(e.mcp !== undefined ? { mcp: e.mcp } : {}),
        ...(e.from !== undefined ? { from: e.from } : {}),
        ...(e.to !== undefined ? { to: e.to } : {}),
        data: clip(e.data),
        guards: trace.guards,
        ...(trace.approval ? { approval: trace.approval } : {}),
        decision: trace.decision,
        hooks: trace.hooks,
      });
    };
  }

  /** Asks the visitor through the stream; declines after the ask timeout, or when nobody is listening. */
  approver() {
    return ({ event, handlers, reasons }: { event: { name: string; tool?: string; data: Record<string, unknown>; session: { agent: string } }; handlers: string[]; reasons: string[] }): Promise<boolean> => {
      if (!this.#emit) return Promise.resolve(false);
      const id = randomBytes(8).toString('hex');
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => settle(false), this.#options.askTimeoutMs ?? 120_000);
        const settle = (approved: boolean) => {
          clearTimeout(timer);
          this.#asks.delete(id);
          resolve(approved);
        };
        this.#asks.set(id, settle);
        this.emit({ type: 'ask', at: Date.now(), id, agent: event.session.agent, name: event.name, ...(event.tool !== undefined ? { tool: event.tool } : {}), data: clip(event.data), handlers, reasons });
      });
    };
  }

  /** A human@1 approval, put to the visitor as an ask: yes approves, no (or no answer) denies. */
  humanChannel(): HumanChannel {
    const ask = this.approver();
    return {
      ask: async (request) => {
        const approved = await ask({ event: { name: 'approval', data: { question: request.question }, session: { agent: request.workflow } }, handlers: ['human@1'], reasons: [request.question] });
        return approved ? { verdict: 'approve' } : { verdict: 'deny', reason: 'the visitor declined' };
      },
    };
  }

  /** The visitor's answer to an ask. False when there is no such pending ask. */
  answer(askId: string, approved: boolean): boolean {
    const settle = this.#asks.get(askId);
    if (!settle) return false;
    settle(approved);
    return true;
  }

  /**
   * Run one turn. `params` (a starter prompt's) are the agent's params for its session, so they
   * apply only on the turn that starts it; a crew has no params. `files` are the visitor's
   * attachments, already held to the upload limits (src/media.ts).
   * The caller must hold `busy` (through {@link Playground.reserveTurn}) for the duration of this call; it
   * is not set here, so that a caller can reserve it before this turn's body is even read.
   */
  async turn(text: string, emit: (event: StreamEvent) => void, options: { params?: Record<string, unknown> | undefined; files?: FilePart[] } = {}): Promise<void> {
    if (this.#closed) throw new RequestError('this session has ended; start a new one', 410);
    const params = options.params;
    const files = options.files ?? [];
    if (params !== undefined && this.#kind === 'crew') throw new RequestError('a crew has no params');
    if (params !== undefined && this.#agentSession) throw new RequestError("this starter prompt sets the agent's params, which apply when its session starts; start a new session to use it", 409);
    if (typeof text !== 'string' || (text.trim() === '' && files.length === 0)) throw new RequestError('say something');
    if (text.length > LIMITS.messageChars) throw new RequestError(`messages are limited to ${LIMITS.messageChars} characters`);
    if (files.length > 0 && this.#kind === 'crew') throw new RequestError('the playground attaches files to single agents only; a crew takes text');
    if (this.#turns >= LIMITS.turnsPerSession) throw new RequestError(`a session has at most ${LIMITS.turnsPerSession} turns; start a new one`, 429);
    if (!this.#options.ledger.open) throw new RequestError("the playground has spent today's budget; it reopens at 00:00 UTC", 402);
    this.#turns++;
    this.#searches = 0;
    this.#emit = emit;
    try {
      if (this.#kind === 'crew') {
        const onEvent = (event: CrewEvent) => {
          if (event.type === 'ui') emit(uiEvent(event, event.member, event.member));
        };
        const result = await this.#crew!.run(text, { onEvent });
        emit({ type: 'reply', at: Date.now(), status: result.status, text: result.text, ...(result.decision !== undefined ? { decision: result.decision } : {}), ...(result.votes ? { votes: result.votes } : {}) });
      } else {
        // The params are validated here, against the agent's `params`, like any session's.
        this.#agentSession ??= await this.#agent!.startSession(params !== undefined ? { params } : {});
        const result = await this.#agentSession.turn(turnInput(text, files));
        if (result.status === 'ok') {
          if (result.ui) emit(uiEvent(result.ui, this.#agent!.definition.name));
          const typed = { ...(result.output !== undefined && !result.ui ? { output: result.output } : {}), ...(result.uiWithheld !== undefined ? { uiWithheld: result.uiWithheld } : {}) };
          emit({ type: 'reply', at: Date.now(), status: 'ok', text: result.text, ...replyParts(result.parts), ended: result.ended, ...typed });
        } else {
          emit({ type: 'reply', at: Date.now(), status: result.status, ...('event' in result ? { event: result.event } : {}), text: '', reason: result.reason, ended: result.ended, ...(result.status === 'invalid' ? { errors: result.errors } : {}) });
        }
      }
    } catch (error) {
      // A part outside the agent's io.input: refused before the harness saw the turn.
      if (error instanceof MediaError) emit({ type: 'reply', at: Date.now(), status: 'refused', event: 'io', text: '', reason: error.problems.join('; '), ended: false });
      else emit({ type: 'error', at: Date.now(), message: describe(error) });
    } finally {
      for (const settle of this.#asks.values()) settle(false);
      await this.#reportLineages(emit);
      emit({ type: 'done', at: Date.now(), sessionUsd: this.spentUsd });
      this.#emit = undefined;
      this.touch();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const settle of this.#asks.values()) settle(false);
    await this.#agentSession?.close().catch(() => {});
    await this.#crew?.close().catch(() => {});
    this.#kest?.close();
    this.#releaseKest?.();
    for (const token of this.#tokens) this.#options.proxy.unregister(token);
    await rm(this.#root, { recursive: true, force: true });
  }
}

/** A ui@1 event for the browser: the tree as the runtime validated it, never rewritten. */
function uiEvent(ui: UiEvent, agent: string, member?: string): StreamEvent {
  return { type: 'ui', at: Date.now(), agent, ...(member !== undefined ? { member } : {}), id: ui.id, library: ui.library, payload: ui.payload, ...(ui.fallback !== undefined ? { fallback: ui.fallback, fallbackType: ui.fallbackType } : {}) };
}

/** A run's failure as the visitor sees it. */
function describe(error: unknown): string {
  if (error instanceof SessionDeniedError) return `${error.event} was denied${error.reason ? `: ${error.reason}` : ''}`;
  if (error instanceof CrewLimitError) return error.message;
  const message = (error as Error)?.message ?? String(error);
  if (/402|spend cap/.test(message)) return "the playground has spent today's budget; it reopens at 00:00 UTC";
  return message.split('\n')[0]!.slice(0, 500);
}
