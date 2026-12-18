import { randomUUID } from 'node:crypto';
import { relative, sep } from 'node:path';
import type { Lock, RegistryResolver } from 'crewcompose';
import type { BoundTool, HarnessAdapter, SessionPlan, SubAgentPlan, ToolImplementation } from './adapter.ts';
import type { AgentOptions, CrewSessionOptions, ResumeOptions, SessionOptions } from './agent-options.ts';
import { trackSecrets } from './bindings.ts';
import { budgetIssues, CORE_PARTS, unsupportedIssues, workspaceNotices, type Support } from './capabilities.ts';
import { ContextManager, type Summarizer } from './context.ts';
import { BindingError, SessionDeniedError, UnsupportedFeatureError, type UnsupportedIssue } from './errors.ts';
import { defaultExtensionAppliers, type ExtensionApplier } from './extensions.ts';
import { ModelFallback } from './fallback.ts';
import { HandlerRegistry, type SessionParent } from './handlers.ts';
import { agentBlocks, bindInstrumentation, composeObservers, resolveInstrumentation, type Instrumentation } from './instrumentation.ts';
import { SessionMeter, tightenLimits, type LimitCap } from './limits.ts';
import { loadAgent } from './load.ts';
import { fileParts, type MediaFetcher, type TurnInput } from './media.ts';
import { forgetOwner, ownerMemories, type MemoryAdmin, type MemoryOwner } from './memory/admin.ts';
import { checkProviders, indexKnowledge, SessionSources } from './memory/sources.ts';
import type { Identity, KnowledgeIndex, KnowledgeIndexer, MemoryItem } from './memory/types.ts';
import { sessionOutput, type SessionOutput } from './output.ts';
import { describeParams, validateParams } from './params.ts';
import { Policy, type Approver, type HookFailure, type PolicyObserver } from './policy.ts';
import {
  assertPreflight,
  envSecrets,
  exposedTo,
  fillRemoteSecrets,
  fillServer,
  type EnvironmentResolver,
  type Needs,
  type SecretResolver,
} from './preflight.ts';
import type { RemoteOptions } from './remote.ts';
import { agentForSession } from './session-agent.ts';
import { checkResumable, newSessionRecord } from './session-record.ts';
import { AgentSession, TurnStore, type NativeSession, type SessionRuntime, type TurnResult } from './session.ts';
import { MemorySessionStore } from './sessions/memory.ts';
import { historyOf, transcript, TurnRecorder, type HistoryTurn } from './sessions/recorder.ts';
import { SessionStoreError, type SessionStore, type TurnRecord } from './sessions/types.ts';
import { bindTools, toolGate } from './tools.ts';
import type { RemoteSpec, ResolvedAgent, WorkspaceSpec } from './types.ts';
import { WorkspaceGuard } from './workspace.ts';

export type { MemoryOwner } from './memory/admin.ts';
export { AgentSession, type NativeSession, type TurnResult, type TurnRules } from './session.ts';
export { deniedMessage, toText } from './tools.ts';
export { validateParams } from './params.ts';
export { envSecrets, fillRemoteSecrets, type SecretResolver } from './preflight.ts';

export type { AgentOptions, CrewSessionOptions, ResumeOptions, SessionOptions } from './agent-options.ts';

/**
 * Load (if given a path), validate and bind an agent to a harness. Fails before any
 * session starts if the file is invalid, a handler, tool implementation or secret is
 * missing, or the harness cannot carry a part the agent uses.
 */
export async function createAgent(source: string | ResolvedAgent, options: AgentOptions): Promise<Agent> {
  const handlers = options.handlers ?? new HandlerRegistry();
  const resolved =
    typeof source === 'string'
      ? await loadAgent(source, { registry: options.registry, handlers: handlers.catalog(), lock: options.lock })
      : source;
  const instrumentation = await resolveInstrumentation(options.instrumentation, agentBlocks(resolved));
  return Agent.bind(resolved, { ...options, handlers, instrumentation });
}

type BoundOptions = AgentOptions & { handlers: HandlerRegistry };

/** The extension blocks an agent file carries, by key. */
function blocksOf(definition: ResolvedAgent): Record<string, unknown> {
  return Object.assign({}, ...definition.extensions.map((e) => e.blocks));
}

/** What a session plan comes with that only the runtime sees. */
interface Prepared {
  plan: SessionPlan;
  sources: SessionSources;
  recorder: TurnRecorder;
  filled: ReadonlyMap<string, string>;
  /** How the session produces its declared output, when the agent has one. */
  output: SessionOutput | undefined;
}

export class Agent {
  readonly definition: ResolvedAgent;
  readonly adapter: HarnessAdapter;
  /** Where this agent's sessions are kept. */
  readonly sessions: SessionStore;
  /** What the operator should know: workspace parts a `best_effort` workspace leaves unenforced, and parts an optional secret disabled. */
  readonly notices: UnsupportedIssue[];
  readonly #options: BoundOptions;
  readonly #subAgents: Map<string, Agent>;
  readonly #appliers: Record<string, ExtensionApplier>;
  readonly #indexes: Map<string, KnowledgeIndex>;
  readonly #observe: PolicyObserver | undefined;

  private constructor(
    definition: ResolvedAgent,
    options: BoundOptions,
    subAgents: Map<string, Agent>,
    appliers: Record<string, ExtensionApplier>,
    sessions: SessionStore,
    indexes: Map<string, KnowledgeIndex>,
    observe: PolicyObserver | undefined,
    notices: UnsupportedIssue[],
  ) {
    this.definition = definition;
    this.adapter = options.adapter;
    this.sessions = sessions;
    this.notices = notices;
    this.#options = options;
    this.#subAgents = subAgents;
    this.#appliers = appliers;
    this.#indexes = indexes;
    this.#observe = observe;
  }

  static async bind(definition: ResolvedAgent, options: BoundOptions): Promise<Agent> {
    const appliers = { ...defaultExtensionAppliers, ...options.extensions };
    const ignored = new Set(options.ignoreExtensions ?? []);
    const issues: UnsupportedIssue[] = [];
    for (const ext of definition.extensions) {
      for (const key of Object.keys(ext.blocks)) {
        if (!appliers[key] && !ignored.has(key)) {
          issues.push({ part: 'extensions', pointer: `/${key}`, message: `no applier for the "${key}" block of ${ext.ref}; register one or list it in ignoreExtensions` });
        }
      }
    }
    issues.push(...budgetIssues(definition.limits, options.adapter.crew));
    // The core carries out io, model.fallback and model.context itself, so no adapter can drop them silently.
    const core = unsupportedIssues(definition, options.adapter.capabilities).filter((issue) => (CORE_PARTS as readonly string[]).includes(issue.part));
    issues.push(...core);
    // A workspace the harness cannot enforce is refused here too, whatever the adapter's own prepare checks: never silently weakened.
    issues.push(...unsupportedIssues(definition, options.adapter.capabilities).filter((issue) => issue.part.startsWith('workspace.')));
    if (issues.length > 0) throw new UnsupportedFeatureError(options.adapter.id, issues);

    const summarizer = definition.model?.context?.summarizer;
    if (summarizer && 'handler' in summarizer && !options.summarizers?.[summarizer.handler]) {
      throw new BindingError(`no summariser "${summarizer.handler}" (model.context.summarizer.handler) is registered`);
    }
    const missing = definition.tools.filter((t) => t.kind === 'function' && !options.tools?.[t.name] && !options.doubles?.[t.name]).map((t) => t.name);
    if (missing.length > 0) throw new BindingError(`no implementation for tool${missing.length > 1 ? 's' : ''} ${missing.map((m) => `"${m}"`).join(', ')}`);
    checkProviders(definition, options.handlers);
    const sessions = options.sessions ?? new MemorySessionStore();
    if (definition.session?.durable && !sessions.durable) {
      throw new BindingError(`agent "${definition.name}" asks for durable sessions (session.durable: true), but the session store is not durable`);
    }

    // Pre-flight: every required secret and environment value now, all missing ones at once. Sessions fill their own copies.
    const checked = assertPreflight(definition, needsOf(options));
    await options.adapter.prepare(definition);
    const instrumented = bindInstrumentation(options.instrumentation || [], {
      kind: 'agent',
      name: definition.name,
      ...(definition.version !== undefined ? { version: definition.version } : {}),
      blocks: blocksOf(definition),
      agent: definition,
      ...(definition.lock ? { lock: definition.lock } : {}),
      secrets: options.secrets ?? envSecrets,
    });

    const subAgents = new Map<string, Agent>();
    for (const tool of definition.tools) {
      if (tool.kind === 'agent' && !options.doubles?.[tool.name]) subAgents.set(tool.name, await Agent.bind(tool.agent, options));
    }
    const indexes = await indexKnowledge(definition, options.knowledgeIndexer);
    const notices = [
      ...workspaceNotices(definition, options.adapter.capabilities),
      ...[...checked.disabled].map(([part, reason]) => ({ part, pointer: `/${part.replace('.', '/')}`, message: `disabled: ${reason}` })),
    ];
    return new Agent(definition, options, subAgents, appliers, sessions, indexes, composeObservers(options.observe, instrumented), notices);
  }

  get #needs(): Needs {
    return needsOf(this.#options);
  }

  /** Start a session: validate params, run `on_session_start`, store the session, then open the harness session. */
  async startSession(options: CrewSessionOptions = {}): Promise<AgentSession> {
    const prepared = this.#prepare(options, [], this.sessionOutput());
    const { plan } = prepared;
    const start = await plan.policy.evaluate('on_session_start', { params: plan.params, resumed: false });
    if (start.verdict === 'deny') throw new SessionDeniedError('on_session_start', start.reason);
    const record = await this.sessions.create(newSessionRecord(this.definition, plan.sessionId, plan.params, options.identity, this.#options.sessionRetention));
    const harness = await this.adapter.createSession(plan);
    return this.#session(prepared, 0, false, harness, record.generation);
  }

  /**
   * Resume a stored session on this agent's harness: its turns are replayed into a new harness
   * session (or, for a harness that cannot be seeded, into the prompt) and new turns continue
   * after them. Refused when the session ended, belongs to another agent, or the agent file or
   * lock changed since it started (unless `allowChanged`).
   */
  async resumeSession(id: string, options: ResumeOptions = {}): Promise<AgentSession> {
    const stored = await this.sessions.load(id);
    if (!stored) throw new SessionStoreError('not-found', `no session ${id}`);
    const { session, turns } = stored;
    checkResumable(session, this.definition, options);
    const support = this.adapter.capabilities['sessions.resume'];
    if (support.support === 'unsupported') throw new UnsupportedFeatureError(this.adapter.id, [{ part: 'sessions.resume', pointer: '', message: support.note }]);
    const prepared = this.#prepare({ params: session.params, sessionId: id, identity: session.identity }, historyOf(turns), this.sessionOutput());
    // The session's limits continue from its stored counters: resuming does not reset a budget (§7.5).
    const counters = turns.findLast((turn) => turn.counters !== undefined)?.counters;
    if (counters) prepared.plan.limits.restore(counters);
    const start = await prepared.plan.policy.evaluate('on_session_start', { params: prepared.plan.params, resumed: true });
    if (start.verdict === 'deny') throw new SessionDeniedError('on_session_start', start.reason);
    const harness = await this.adapter.createSession(prepared.plan);
    return this.#session(prepared, turns.length, true, harness, session.generation);
  }

  /**
   * Every item the agent's memories hold for an owner, by memory: how a user sees what the
   * agent remembers about them. A recall like any other: only items within the memory's retention
   * (by the agent's clock), `after_recall` runs per memory, and a denied memory's items are withheld.
   */
  async memories(owner: MemoryOwner): Promise<Record<string, MemoryItem[]>> {
    return ownerMemories(this.#memoryAdmin(), owner);
  }

  /**
   * Delete everything the agent's memories hold for an owner ("forget me"), or one memory's.
   * Returns the count deleted, by memory. A deletion the person asked for, not a recall or a
   * write: `on_memory_forget` runs hooks only, so nothing here can be blocked or altered.
   */
  async forget(owner: MemoryOwner, options: { memory?: string } = {}): Promise<Record<string, number>> {
    return forgetOwner(this.#memoryAdmin(), owner, options.memory);
  }

  #memoryAdmin(): MemoryAdmin {
    const { handlers, approve, onHookError, observe } = this.#options;
    return { agent: this.definition, handlers, secrets: this.#needs.secrets, environment: this.#needs.environment, approve, onHookError, observe, now: this.#options.now?.() ?? new Date() };
  }

  #session(prepared: Prepared, turns: number, resumed: boolean, harness: Awaited<ReturnType<HarnessAdapter['createSession']>>, generation: string): AgentSession {
    const { plan } = prepared;
    const rules = { io: this.definition.io, harness: this.adapter.id, fetchMedia: this.#options.fetchMedia };
    return new AgentSession(plan.sessionId, plan.policy, harness, plan.limits, plan.fallback, this.#runtime(prepared, turns, resumed, generation), prepared.output, rules);
  }

  #runtime(prepared: Prepared, turns: number, resumed: boolean, generation: string): SessionRuntime {
    return { store: this.sessions, sources: prepared.sources, recorder: prepared.recorder, filled: prepared.filled, redact: this.#options.redact, turns, resumed, generation };
  }

  /**
   * How one session of this agent produces its declared output: natively, or by the generated
   * `respond` tool. `support` overrides the adapter's own declared capability, for callers that
   * must always use the emulated path (a native sub-agent's `DelegationGate` has no channel for
   * a native structured value).
   */
  sessionOutput(support?: Support): SessionOutput | undefined {
    const spec = this.definition.output;
    return spec ? sessionOutput(spec, support ?? this.adapter.capabilities[spec.kind === 'ui' ? 'output.ui' : 'output.json'].support) : undefined;
  }

  /**
   * The session plan a harness would be given, without running any event or opening a
   * session. The caller then owns the plan's policy events.
   */
  plan(options: CrewSessionOptions = {}, output: SessionOutput | undefined = this.sessionOutput()): SessionPlan {
    return this.#prepare(options, [], output).plan;
  }

  /**
   * A session for the lead's harness to run as a native sub-agent (a crew delegate): its plan,
   * and `start`, which stores the session like {@link startSession} does. The caller runs its
   * session and turn events around each delegation and stores each delegation as a turn.
   * `output` is how the delegate produces its declared output (a crew passes the emulated one).
   */
  delegate(options: CrewSessionOptions = {}, output: SessionOutput | undefined = this.sessionOutput()): NativeSession {
    const prepared = this.#prepare(options, [], output);
    const { plan } = prepared;
    return {
      plan,
      ...(output ? { output } : {}),
      start: async () => {
        const record = await this.sessions.create(newSessionRecord(this.definition, plan.sessionId, plan.params, options.identity, this.#options.sessionRetention));
        return new TurnStore(plan.sessionId, this.#runtime(prepared, 0, false, record.generation));
      },
    };
  }

  #prepare(options: CrewSessionOptions, history: HistoryTurn[], output: SessionOutput | undefined): Prepared {
    // Pre-flight again, before on_session_start: a secret can go away between bind and session.
    const { disabled } = assertPreflight(this.definition, this.#needs);
    const params = validateParams(this.definition, options.params ?? {});
    // File params are described, never inlined, wherever params reach text or guards (SPEC.md §5.1).
    const described = describeParams(this.definition, params, options.params ?? {});
    // Templates filled and when: applied once, here: the harness only ever sees this view.
    const definition = agentForSession(this.definition, described, this.#options.handlers.catalog());
    const sessionId = options.sessionId ?? randomUUID();
    const recorder = new TurnRecorder();
    const ws = options.workspace;
    const cwd = ws?.cwd ?? (this.definition.workspace ? undefined : ws?.inheritedCwd);
    const workspace = new WorkspaceGuard(
      ws?.root ?? this.#options.workspaceRoot ?? process.cwd(),
      [...(this.definition.workspace ? [this.definition.workspace] : []), ...(ws?.boundaries ?? [])],
      cwd,
    );
    const session = { id: sessionId, agent: definition.name, params: described, ...(options.parent ? { parent: options.parent } : {}) };
    const policy = new Policy(definition, session, {
      handlers: this.#options.handlers,
      approve: this.#options.approve,
      onHookError: this.#options.onHookError,
      observe: composeObservers(recorder.observe.bind(recorder), this.#observe),
    });
    // Every secret the session fills is remembered by value, so its stored turns never carry it.
    const { resolver, filled } = trackSecrets(this.#needs.secrets);
    const needs: Needs = { ...this.#needs, secrets: resolver };
    const sources = new SessionSources({
      agent: definition,
      handlers: this.#options.handlers,
      indexes: this.#indexes,
      identity: options.identity ?? {},
      sessionId,
      policy,
      secrets: resolver,
      environment: needs.environment,
      ...(this.#options.now ? { now: this.#options.now } : {}),
    });
    let prompt = [this.#prompt(definition, described), options.promptAppend, output?.prompt].filter(Boolean).join('\n\n');
    // A harness that cannot be seeded with prior messages gets them as a prompt section.
    let seed = history;
    if (history.length > 0 && this.adapter.capabilities['sessions.resume'].support !== 'native') {
      prompt = `${prompt}\n\n${transcript(history)}`;
      seed = [];
    }
    const limits = tightenLimits(definition.limits, options.limits);
    const budget = budgetIssues(limits, this.adapter.crew);
    if (budget.length > 0) throw new UnsupportedFeatureError(this.adapter.id, budget);
    const meter = new SessionMeter(limits, policy);
    const model = definition.model;
    const tools = [
      ...this.#tools(definition, sessionId, params, meter, workspace, disabled, needs),
      ...sources.tools(),
      ...(options.tools ?? []),
      ...(output?.tool ? [output.tool] : []),
    ];
    const names = new Set<string>();
    for (const tool of tools) {
      if (names.has(tool.name)) throw new BindingError(`tool "${tool.name}" is defined twice (a memory or knowledge source, or the declared output's respond tool, generates it too)`);
      names.add(tool.name);
    }
    const bounded = workspace.boundaries.length > 0;
    const plan: SessionPlan = {
      agent: definition,
      sessionId,
      prompt,
      model: definition.model,
      params,
      tools,
      mcp: definition.mcp
        .filter((server) => !disabled.has(`mcp.${server.name}`) && (server.transport !== 'http' || !bounded || workspace.allowsUrl(server.url)))
        .map((server) => {
          const filledServer = fillServer(structuredClone(server), needs, this.definition.environment);
          if (filledServer.transport === 'stdio' && bounded) filledServer.cwd = workspace.cwd;
          return filledServer;
        }),
      skills: definition.skills,
      gate: toolGate(policy, tools, meter, workspace, this.adapter.toolArguments),
      policy,
      subagents: options.subagents ?? [],
      history: seed,
      limits: meter,
      fallback: new ModelFallback(model, policy, tools.length > 0 || definition.mcp.length > 0),
      context: model?.context ? new ContextManager(model.context, policy, this.#options.summarizers ?? {}) : undefined,
      ...(output ? { output: output.plan } : {}),
      ...(bounded ? { workspace: { root: workspace.root, cwd: workspace.cwd } } : {}),
    };
    return { plan, sources, recorder, filled, output };
  }

  /** Run one prompt in a fresh session and close it. */
  async run(input: TurnInput, options: SessionOptions = {}): Promise<TurnResult> {
    const session = await this.startSession(options);
    try {
      return await session.turn(input, options.signal ? { signal: options.signal } : {});
    } finally {
      await session.close();
    }
  }

  #prompt(definition: ResolvedAgent, params: Record<string, unknown>): string {
    const parts = [this.#options.renderPrompt ? this.#options.renderPrompt(definition.prompt, params) : definition.prompt];
    for (const ext of definition.extensions) {
      for (const [key, block] of Object.entries(ext.blocks)) {
        const applier = this.#appliers[key];
        if (!applier || this.#options.ignoreExtensions?.includes(key)) continue;
        const effect = applier(block, { params });
        if (effect.prompt) parts.push(effect.prompt);
      }
    }
    return parts.join('\n\n');
  }

  #tools(
    definition: ResolvedAgent,
    sessionId: string,
    params: Record<string, unknown>,
    meter: SessionMeter,
    workspace: WorkspaceGuard,
    disabled: Map<string, string>,
    needs: Needs,
  ): BoundTool[] {
    const enabled = definition.tools.filter((tool) => !disabled.has(tool.kind === 'function' ? tool.part : `tools.${tool.name}`));
    const remotes = new Map<string, RemoteSpec>();
    const blocked = new Map<string, string>();
    for (const tool of enabled) {
      if (tool.kind !== 'remote' || this.#options.doubles?.[tool.name]) continue;
      const spec = fillRemoteSecrets(structuredClone(tool.remote), needs.secrets, `remote agent tool "${tool.name}"`, needs, this.definition.environment);
      remotes.set(tool.name, spec);
      const endpoint = spec.card ?? spec.url;
      if (workspace.boundaries.length > 0 && endpoint !== undefined && !workspace.allowsUrl(endpoint)) {
        blocked.set(tool.name, `[remote agent ${tool.name}: workspace: ${new URL(endpoint).host} is not on the network allow-list]`);
      }
    }
    return bindTools(enabled, {
      agent: this.definition.name,
      sessionId,
      params,
      io: this.definition.io,
      implementations: this.#options.tools ?? {},
      remotes,
      remote: this.#options.remote,
      fetchMedia: this.#options.fetchMedia,
      doubles: this.#options.doubles,
      limits: meter,
      exposure: (tool) => exposedTo(this.definition, tool.part, needs),
      blocked,
      runSubAgent: async (name, prompt, subParams, signal) => {
        // A sub-agent works under its parent's root, never with a wider boundary than the parent's.
        const result = await this.#subAgents.get(name)!.run(prompt, {
          params: subParams,
          parent: { id: sessionId, tool: name },
          ...(signal ? { signal } : {}),
          workspace: { root: workspace.root, boundaries: workspace.boundaries, inheritedCwd: relative(workspace.root, workspace.cwd).split(sep).join('/') },
        });
        // What a sub-agent spends counts against the calling session too (§7.5).
        if ('counters' in result) meter.addSpend(result.counters);
        if (result.status !== 'ok') return [{ type: 'text', text: `[sub-agent ${name}: ${result.reason}]` }];
        if (result.output === undefined) return result.parts;
        // A sub-agent's declared output is its tool result, as JSON, with any files it returned.
        return [{ type: 'text', text: JSON.stringify(result.output) }, ...fileParts(result.parts)];
      },
    });
  }
}

function needsOf(options: AgentOptions): Needs {
  return {
    secrets: options.secrets ?? envSecrets,
    environment: options.environment ?? ((name) => process.env[name]),
    toolSecrets: options.toolSecrets,
    stoodIn: new Set(Object.keys(options.doubles ?? {}).map((name) => `tools.${name}`)),
  };
}
