import { randomBytes } from 'node:crypto';
import { mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';
import {
  AgentLoadError,
  BindingError,
  createAgent,
  createCrew,
  loadAgent,
  loadCrew,
  UnsupportedFeatureError,
  type Agent,
  type Crew,
  type FilePart,
  type HandlerRegistry,
  type HarnessAdapter,
  type Metadata,
  type ModelPreferences,
  type ResolvedAgent,
  type ResolvedCrew,
} from '@crewcompose/adapter';
import { parseYaml } from 'crewcompose';
import { catalogue as catalogueOf, type Catalogue } from './catalogue.ts';
import { playgroundHandlers, playgroundTools, webSearch } from './host.ts';
import { kestExtensions, kestIssues, KestStartError, registerKestForCheck, startKestSidecar, usesKest } from './kest.ts';
import type { Ledger } from './ledger.ts';
import { chooseModel, DEFAULT_MODEL, type PlaygroundModel } from './models.ts';
import { PlaygroundSession } from './playground-session.ts';
import { checkFiles, clampCrew, RequestError, sandboxed, sandboxIssues, writeFiles } from './sandbox.ts';
import type { CheckResult, Problem, RunRequest, ServiceOptions, StreamEvent } from './session-types.ts';

/** What a loaded file set is, before it is bound to a harness, with the entry's catalogue `metadata`. */
type Loaded = ({ kind: 'agent'; agent: ResolvedAgent } | { kind: 'crew'; crew: ResolvedCrew }) & { metadata: Metadata | undefined };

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
      session.attach(bound.check.kind!, bound.agent, bound.crew, bound.check.catalogue);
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

  /** Whether a turn could start right now: checked (and re-checked, atomically, by {@link reserveTurn}) before buffering a turn's body. */
  turnsAvailable(): boolean {
    return this.#activeTurns < (this.#options.maxActiveTurns ?? 3);
  }

  /**
   * Claims the session and a server-wide slot for one turn, synchronously: no `await` happens between
   * the busy/cap check and claiming them, so two requests racing to buffer a turn's body cannot both
   * pass. Throws the same errors `turn()` would, before anything is read. Release with {@link releaseTurn}.
   */
  reserveTurn(session: PlaygroundSession): void {
    if (session.busy) throw new RequestError('a turn is already running in this session', 409);
    if (!this.turnsAvailable()) throw new RequestError('the playground is busy; try again in a minute', 503);
    session.busy = true;
    this.#activeTurns++;
  }

  /** Releases a slot {@link reserveTurn} claimed, however the turn ended. */
  releaseTurn(session: PlaygroundSession): void {
    this.#activeTurns--;
    session.busy = false;
  }

  /**
   * Run one turn, unless too many are running already. `params` (a starter prompt's) apply when
   * the agent's session starts, so only on its first turn. `files` are already held to the
   * upload limits.
   */
  async turn(session: PlaygroundSession, text: string, emit: (event: StreamEvent) => void, options: { params?: Record<string, unknown> | undefined; files?: FilePart[] } = {}): Promise<void> {
    this.reserveTurn(session);
    try {
      await session.turn(text, emit, options);
    } finally {
      this.releaseTurn(session);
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
    const doc = parsed.value as { spec?: unknown; metadata?: unknown } | undefined;
    if (doc?.spec === 'crew/v1') {
      const crew = await loadCrew(path, { registry: this.#options.registry, handlers, lock: false });
      // The crew validated, so its `metadata` (if any) has the agent/v1 §3.1 shape.
      const metadata = (crew as { metadata?: Metadata }).metadata ?? (typeof doc.metadata === 'object' && doc.metadata !== null ? (doc.metadata as Metadata) : undefined);
      return { kind: 'crew', crew, metadata };
    }
    const agent = await loadAgent(path, { registry: this.#options.registry, handlers, lock: false });
    return { kind: 'agent', agent, metadata: agent.metadata };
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
    let catalogue: Catalogue | undefined;
    const result = (stage: CheckResult['stage'], kind: CheckResult['kind'], problems: Problem[], extra: Partial<CheckResult> = {}): Bound => ({
      check: { ok: stage === undefined, kind, ...(stage ? { stage } : {}), problems, bindings: [], clamped: [], ...(catalogue ? { catalogue } : {}), ...extra },
    });

    let loaded: Loaded;
    try {
      loaded = await this.#load(dir, entry);
    } catch (error) {
      if (error instanceof AgentLoadError) return result('invalid', undefined, await this.#loadProblems(error, dir, fileOf, problem));
      throw error;
    }
    const kind = loaded.kind;
    const identity = loaded.kind === 'agent' ? loaded.agent : loaded.crew;
    catalogue = catalogueOf(identity, loaded.metadata, entry, request.locale);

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
        return { check: { ok: true, kind, problems: [], bindings, clamped, catalogue }, agent };
      }
      const members = loaded.crew.members.flatMap((m) => (m.kind === 'local' ? [m] : []));
      const adapters = Object.fromEntries(members.map((m) => [m.name, adapterFor(m.name)]));
      const crew = await createCrew(loaded.crew, {
        ...common,
        adapter: adapters[members[0]!.name]!,
        adapters,
        tools: playgroundTools(members.map((m) => m.agent), search),
        // human@1 asks the visitor, as an ask guard does; a check alone never asks.
        human: live ? live.session.humanChannel() : { ask: async () => ({ verdict: 'deny' }) },
        registry: this.#options.registry,
      });
      return { check: { ok: true, kind, problems: [], bindings, clamped, catalogue }, crew };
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
