import { randomBytes } from 'node:crypto';
import { mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';
import {
  AgentLoadError,
  BindingError,
  createAgent,
  createCrew,
  CrewLimitError,
  loadAgent,
  loadCrew,
  SessionDeniedError,
  UnsupportedFeatureError,
  type Agent,
  type AgentSession,
  type Crew,
  type HandlerRegistry,
  type HarnessAdapter,
  type ModelPreferences,
  type PolicyTrace,
  type ResolvedAgent,
  type ResolvedCrew,
} from '@agentspec/adapter';
import { registerKest } from '@agentspec/kest';
import { parseYaml, type RegistryResolver } from 'agentspec';
import type { AdapterFactory, HarnessId } from './harness.ts';
import { playgroundHandlers, playgroundTools, webSearch } from './host.ts';
import { kestExtensions, kestIssues, KestStartError, registerKestForCheck, startKestSidecar, usesKest, type KestEntryView, type KestSidecar } from './kest.ts';
import type { Ledger } from './ledger.ts';
import { chooseModel, DEFAULT_MODEL, type PlaygroundModel } from './models.ts';
import type { MeteringProxy, Usage } from './proxy.ts';
import { checkFiles, clampCrew, LIMITS, RequestError, sandboxed, sandboxIssues, writeFiles } from './sandbox.ts';

/** One problem shown in the editor: a validator diagnostic, a sandbox refusal or a harness refusal. */
export interface Problem {
  /** The file it is in, relative to the file set. */
  file: string;
  code: string;
  pointer: string;
  message: string;
  line?: number;
  column?: number;
}

/** What `check` (and a refused `create`) answers. */
export interface CheckResult {
  ok: boolean;
  kind: 'agent' | 'crew' | undefined;
  /** `invalid`: the validator; `sandbox`: the playground will not run it; `harness`: the harness refused it at load time. */
  stage?: 'invalid' | 'sandbox' | 'harness';
  problems: Problem[];
  /** The model each agent runs on, by agent (member) name. */
  bindings: { agent: string; model: string; family: string }[];
  /** Crew limits the playground lowered. */
  clamped: string[];
}

/** A request to run (or check) a file set on a harness. */
export interface RunRequest {
  files: unknown;
  entry: unknown;
  harness: HarnessId;
  /** A model for every agent; otherwise each follows its own `model.prefer`. */
  model?: string | undefined;
}

/** What a turn streams to the browser, one JSON object per line. */
export type StreamEvent =
  | { type: 'event'; at: number; agent: string; session: string; name: string; tool?: string; mcp?: string; from?: string; to?: string; data: unknown; guards: PolicyTrace['guards']; approval?: PolicyTrace['approval']; decision: PolicyTrace['decision']; hooks: PolicyTrace['hooks'] }
  | { type: 'ask'; at: number; id: string; agent: string; name: string; tool?: string; data: unknown; handlers: string[]; reasons: string[] }
  | { type: 'model'; at: number; model: string; inputTokens: number; outputTokens: number; costUsd: number; search?: boolean; sessionUsd: number }
  | { type: 'sandbox'; at: number; tool: string; reason: string }
  | ({ type: 'kest'; at: number } & KestEntryView)
  | { type: 'kest-lineage'; at: number; lineage: string; entries: number; chainTip: string; trust: number; taints: string[]; signer: string; verified: boolean; error?: string }
  | { type: 'reply'; at: number; status: string; text: string; reason?: string; decision?: string; votes?: Record<string, string | null>; ended?: boolean }
  | { type: 'error'; at: number; message: string }
  | { type: 'done'; at: number; sessionUsd: number };

export interface ServiceOptions {
  proxy: MeteringProxy;
  ledger: Ledger;
  registry: RegistryResolver;
  /** examples/handlers.yaml: the handler catalogue files are checked against. */
  handlersPath: string;
  adapters: AdapterFactory;
  /** Where session files and harness scratch directories go. */
  workRoot: string;
  maxSessions?: number;
  maxActiveTurns?: number;
  idleMs?: number;
  /** How long an `ask` waits for the visitor before it declines. */
  askTimeoutMs?: number;
  /** The `agentspec-kest` command. Without it, files that use Kest are refused. */
  kestCommand?: string | undefined;
  /** Sessions with a Kest sidecar running at once (default 4). */
  maxKestSessions?: number;
  /** For the web search tool's calls to the proxy (tests swap it). */
  fetch?: typeof fetch;
  now?: () => number;
}

const clip = (value: unknown, depth = 0): unknown => {
  if (typeof value === 'string') return value.length > 4000 ? `${value.slice(0, 4000)}… [${value.length - 4000} more characters]` : value;
  if (depth > 6 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => clip(v, depth + 1));
  return Object.fromEntries(Object.entries(value).slice(0, 50).map(([k, v]) => [k, clip(v, depth + 1)]));
};

/** What a loaded file set is, before it is bound to a harness. */
type Loaded = { kind: 'agent'; agent: ResolvedAgent } | { kind: 'crew'; crew: ResolvedCrew };

interface Bound {
  check: CheckResult;
  agent?: Agent;
  crew?: Crew;
}

/** The playground service: checks file sets, opens sessions and runs their turns. */
export class Playground {
  readonly #options: ServiceOptions;
  readonly #sessions = new Map<string, PlaygroundSession>();
  #activeTurns = 0;
  /** Kest sidecars running or starting: reserved synchronously, so concurrent `create()` calls cannot both pass the cap. */
  #kestSessions = 0;

  constructor(options: ServiceOptions) {
    this.#options = options;
  }

  get ledger(): Ledger {
    return this.#options.ledger;
  }

  get sessionCount(): number {
    return this.#sessions.size;
  }

  /** Validate, sandbox-check and bind a file set to a harness without running anything. */
  async check(request: RunRequest): Promise<CheckResult> {
    const work = await mkdir(this.#options.workRoot, { recursive: true }).then(() => this.#options.workRoot);
    const { files, entry } = checkFiles(request.files, request.entry);
    const dir = await writeFiles(work, files);
    try {
      return (await this.#bind(dir, files, entry, request, undefined)).check;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Open a session: the same checks as `check`, keeping the bound agent or crew. */
  async create(request: RunRequest): Promise<{ session?: PlaygroundSession; check: CheckResult }> {
    this.sweep();
    if (this.#sessions.size >= (this.#options.maxSessions ?? 24)) throw new RequestError('the playground is full right now; try again in a few minutes', 503);
    const { files, entry } = checkFiles(request.files, request.entry);
    const id = randomBytes(16).toString('hex');
    const root = join(this.#options.workRoot, id);
    const dir = await writeFiles(root, files);
    const workDir = join(root, 'work');
    await mkdir(workDir, { recursive: true });
    const session = new PlaygroundSession(id, request.harness, root, this.#options);
    try {
      const bound = await this.#bind(dir, files, entry, request, { session, workDir });
      if (!bound.check.ok) {
        await session.close();
        return { check: bound.check };
      }
      session.attach(bound.check.kind!, bound.agent, bound.crew);
      this.#sessions.set(id, session);
      return { session, check: bound.check };
    } catch (error) {
      await session.close();
      throw error;
    }
  }

  get(id: string): PlaygroundSession | undefined {
    const session = this.#sessions.get(id);
    if (session) session.touch();
    return session;
  }

  async close(id: string): Promise<void> {
    const session = this.#sessions.get(id);
    this.#sessions.delete(id);
    await session?.close();
  }

  /** Close sessions idle for longer than the idle timeout. */
  sweep(): void {
    const now = (this.#options.now ?? Date.now)();
    for (const [id, session] of this.#sessions) {
      if (!session.busy && now - session.lastUsed > (this.#options.idleMs ?? 15 * 60_000)) void this.close(id);
    }
  }

  async closeAll(): Promise<void> {
    await Promise.allSettled([...this.#sessions.keys()].map((id) => this.close(id)));
  }

  /** Run one turn, unless too many are running already. */
  async turn(session: PlaygroundSession, text: string, emit: (event: StreamEvent) => void): Promise<void> {
    if (this.#activeTurns >= (this.#options.maxActiveTurns ?? 3)) throw new RequestError('the playground is busy; try again in a minute', 503);
    this.#activeTurns++;
    try {
      await session.turn(text, emit);
    } finally {
      this.#activeTurns--;
    }
  }

  /** The handlers files are checked against: the sample catalogue, and kest. */
  #catalog() {
    const handlers = playgroundHandlers(this.#options.handlersPath, () => 0);
    registerKestForCheck(handlers);
    return handlers.catalog();
  }

  async #load(dir: string, entry: string): Promise<Loaded> {
    const handlers = this.#catalog();
    const path = join(dir, entry);
    const parsed = parseYaml(await readFile(path, 'utf8'));
    const spec = (parsed.value as { spec?: unknown } | undefined)?.spec;
    if (spec === 'crew/v1') return { kind: 'crew', crew: await loadCrew(path, { registry: this.#options.registry, handlers, lock: false }) };
    return { kind: 'agent', agent: await loadAgent(path, { registry: this.#options.registry, handlers, lock: false }) };
  }

  async #bind(dir: string, files: Record<string, string>, entry: string, request: RunRequest, live: { session: PlaygroundSession; workDir: string } | undefined): Promise<Bound> {
    const fileOf = (path: string | undefined) => (path ? relative(dir, path) : entry);
    const locate = (file: string, pointer: string) => {
      const text = files[file];
      return text === undefined ? undefined : parseYaml(text).locate(pointer);
    };
    const problem = (file: string, code: string, pointer: string, message: string, line?: number, column?: number): Problem => {
      const at = line !== undefined ? { line, column: column ?? 1 } : locate(file, pointer);
      return { file, code, pointer, message, ...(at ? { line: at.line, column: at.column } : {}) };
    };
    const result = (stage: CheckResult['stage'], kind: CheckResult['kind'], problems: Problem[], extra: Partial<CheckResult> = {}): Bound => ({
      check: { ok: stage === undefined, kind, ...(stage ? { stage } : {}), problems, bindings: [], clamped: [], ...extra },
    });

    let loaded: Loaded;
    try {
      loaded = await this.#load(dir, entry);
    } catch (error) {
      if (error instanceof AgentLoadError) return result('invalid', undefined, await this.#loadProblems(error, dir, fileOf, problem));
      throw error;
    }
    const kind = loaded.kind;

    const refused = [...sandboxIssues(loaded), ...kestIssues(loaded, dir, this.#options.kestCommand !== undefined)];
    if (refused.length > 0) return result('sandbox', kind, refused.map((i) => problem(fileOf(i.file), 'sandbox', i.pointer, i.message)));

    // The model each agent runs on.
    const agents: { name: string; file: string; prefs: ModelPreferences | undefined }[] =
      loaded.kind === 'agent'
        ? [{ name: loaded.agent.name, file: entry, prefs: loaded.agent.model }]
        : loaded.crew.members.flatMap((m) => (m.kind === 'local' ? [{ name: m.name, file: fileOf(m.agent.path), prefs: m.agent.model }] : []));
    const bindings: CheckResult['bindings'] = [];
    const chosen = new Map<string, PlaygroundModel>();
    const problems: Problem[] = [];
    for (const a of agents) {
      const choice = chooseModel(a.prefs, request.harness, request.model);
      if (typeof choice === 'string') problems.push(problem(a.file, 'binding', '/model', `BindingError: ${choice}`));
      else {
        bindings.push({ agent: a.name, model: choice.model.id, family: choice.family });
        chosen.set(a.name, choice.model);
      }
    }
    if (problems.length > 0) return result('harness', kind, problems, { bindings });
    const clamped = loaded.kind === 'crew' ? clampCrew(loaded.crew) : [];

    const adapterFor = (name: string): HarnessAdapter => {
      const model = chosen.get(name)!;
      const workDir = live?.workDir ?? dir;
      const token = live?.session.token(model) ?? 'check-only';
      const inner = this.#options.adapters(request.harness, { proxy: this.#options.proxy.base, token, model, workDir });
      return sandboxed(inner, (info, reason) => live?.session.emit({ type: 'sandbox', at: Date.now(), tool: info.harnessName, reason }));
    };
    // The web search runs on the cheapest model; only its sources are used.
    const search = webSearch(this.#options.proxy.base, live?.session.token(DEFAULT_MODEL) ?? 'check-only', DEFAULT_MODEL.id, {
      allow: () => live?.session.searchAllowed(),
      fetch: this.#options.fetch,
    });
    const handlers: HandlerRegistry = playgroundHandlers(this.#options.handlersPath, () => live?.session.spentUsd ?? 0);
    if (usesKest(loaded)) {
      if (!live) registerKestForCheck(handlers);
      else {
        if (this.#kestSessions >= (this.#options.maxKestSessions ?? 4)) throw new RequestError('too many Kest sessions are open right now; try again in a few minutes', 503);
        this.#kestSessions++;
        live.session.onKestRelease(() => {
          this.#kestSessions--;
        });
        try {
          live.session.useKest(await startKestSidecar(this.#options.kestCommand!, loaded, dir, entry), handlers);
        } catch (error) {
          if (error instanceof KestStartError) return result('invalid', kind, [problem(entry, 'kest', '', `Kest: ${error.message}`)], { bindings, clamped });
          throw error;
        }
      }
    }
    const common = {
      handlers,
      extensions: kestExtensions,
      approve: live ? live.session.approver() : () => false,
      observe: live ? live.session.observer() : undefined,
      onHookError: () => {},
    };
    try {
      if (loaded.kind === 'agent') {
        const agent = await createAgent(loaded.agent, { ...common, adapter: adapterFor(loaded.agent.name), tools: playgroundTools([loaded.agent], search) });
        return { check: { ok: true, kind, problems: [], bindings, clamped }, agent };
      }
      const members = loaded.crew.members.flatMap((m) => (m.kind === 'local' ? [m] : []));
      const adapters = Object.fromEntries(members.map((m) => [m.name, adapterFor(m.name)]));
      const crew = await createCrew(loaded.crew, {
        ...common,
        adapter: adapters[members[0]!.name]!,
        adapters,
        tools: playgroundTools(members.map((m) => m.agent), search),
        registry: this.#options.registry,
      });
      return { check: { ok: true, kind, problems: [], bindings, clamped }, crew };
    } catch (error) {
      if (error instanceof UnsupportedFeatureError) {
        return result('harness', kind, error.issues.map((i) => problem(entry, 'unsupported', i.pointer, `UnsupportedFeatureError: ${i.part}: ${i.message}`)), { bindings, clamped });
      }
      if (error instanceof BindingError) return result('harness', kind, [problem(entry, 'binding', '', `BindingError: ${error.message}`)], { bindings, clamped });
      if (error instanceof AgentLoadError) return result('invalid', kind, await this.#loadProblems(error, dir, fileOf, problem));
      throw error;
    }
  }

  /**
   * A load failure as editor problems. A crew reports a member that failed to load as one
   * diagnostic on its `agent:` line; the member's file is loaded on its own to show its
   * diagnostics where they are. Server paths never reach the visitor.
   */
  async #loadProblems(
    error: AgentLoadError,
    dir: string,
    fileOf: (path: string | undefined) => string,
    problem: (file: string, code: string, pointer: string, message: string, line?: number, column?: number) => Problem,
  ): Promise<Problem[]> {
    const real = await realpath(dir).catch(() => dir);
    const scrub = (text: string) => text.split(`${real}/`).join('').split(`${dir}/`).join('');
    const out: Problem[] = [];
    for (const d of error.diagnostics) {
      const member = /^cannot load (.+?):\n/.exec(d.message)?.[1];
      if (d.code === 'reference-unresolved' && member && (member.startsWith(`${dir}/`) || member.startsWith(`${real}/`))) {
        try {
          await loadAgent(member, { registry: this.#options.registry, handlers: this.#catalog(), lock: false });
        } catch (inner) {
          if (inner instanceof AgentLoadError) {
            const file = scrub(inner.file ?? member);
            out.push(...inner.diagnostics.map((m) => problem(file, m.code, m.pointer, scrub(m.message), m.line, m.column)));
            continue;
          }
        }
      }
      out.push(problem(fileOf(error.file), d.code, d.pointer, scrub(d.message), d.line, d.column));
    }
    return out;
  }
}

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

  attach(kind: 'agent' | 'crew', agent: Agent | undefined, crew: Crew | undefined): void {
    this.#kind = kind;
    this.#agent = agent;
    this.#crew = crew;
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

  /** The visitor's answer to an ask. False when there is no such pending ask. */
  answer(askId: string, approved: boolean): boolean {
    const settle = this.#asks.get(askId);
    if (!settle) return false;
    settle(approved);
    return true;
  }

  async turn(text: string, emit: (event: StreamEvent) => void): Promise<void> {
    if (this.#closed) throw new RequestError('this session has ended; start a new one', 410);
    if (this.busy) throw new RequestError('a turn is already running in this session', 409);
    if (typeof text !== 'string' || text.trim() === '') throw new RequestError('say something');
    if (text.length > LIMITS.messageChars) throw new RequestError(`messages are limited to ${LIMITS.messageChars} characters`);
    if (this.#turns >= LIMITS.turnsPerSession) throw new RequestError(`a session has at most ${LIMITS.turnsPerSession} turns; start a new one`, 429);
    if (!this.#options.ledger.open) throw new RequestError("the playground has spent today's budget; it reopens at 00:00 UTC", 402);
    this.busy = true;
    this.#turns++;
    this.#searches = 0;
    this.#emit = emit;
    try {
      if (this.#kind === 'crew') {
        const result = await this.#crew!.run(text);
        emit({ type: 'reply', at: Date.now(), status: result.status, text: result.text, ...(result.decision !== undefined ? { decision: result.decision } : {}), ...(result.votes ? { votes: result.votes } : {}) });
      } else {
        this.#agentSession ??= await this.#agent!.startSession();
        const result = await this.#agentSession.turn(text);
        if (result.status === 'ok') emit({ type: 'reply', at: Date.now(), status: 'ok', text: result.text, ended: result.ended });
        else emit({ type: 'reply', at: Date.now(), status: result.status, text: '', reason: result.reason, ended: result.ended });
      }
    } catch (error) {
      emit({ type: 'error', at: Date.now(), message: describe(error) });
    } finally {
      for (const settle of this.#asks.values()) settle(false);
      await this.#reportLineages(emit);
      emit({ type: 'done', at: Date.now(), sessionUsd: this.spentUsd });
      this.#emit = undefined;
      this.busy = false;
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

/** A run's failure as the visitor sees it. */
function describe(error: unknown): string {
  if (error instanceof SessionDeniedError) return `${error.event} was denied${error.reason ? `: ${error.reason}` : ''}`;
  if (error instanceof CrewLimitError) return error.message;
  const message = (error as Error)?.message ?? String(error);
  if (/402|spend cap/.test(message)) return "the playground has spent today's budget; it reopens at 00:00 UTC";
  return message.split('\n')[0]!.slice(0, 500);
}
