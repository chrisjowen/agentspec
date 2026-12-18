import { createHash, randomUUID } from 'node:crypto';
import { serializeLock, type Lock, type RegistryResolver } from 'agentspec';
import type { BoundTool, HarnessAdapter, SessionPlan, SubAgentPlan, ToolCallGate, ToolImplementation } from './adapter.ts';
import { envSecrets, fillDeep, fillRemoteSecrets, fillSecrets, trackSecrets, validateParams, type SecretResolver } from './bindings.ts';
import { BindingError, SessionDeniedError, SessionResumeError, UnsupportedFeatureError, type UnsupportedIssue } from './errors.ts';
import { defaultExtensionAppliers, type ExtensionApplier } from './extensions.ts';
import { HandlerRegistry, type SessionParent } from './handlers.ts';
import { agentBlocks, bindInstrumentation, composeObservers, resolveInstrumentation, type Instrumentation } from './instrumentation.ts';
import { loadAgent } from './load.ts';
import { checkMemoryScope, checkProviders, indexKnowledge, SessionSources } from './memory/sources.ts';
import type { Identity, KnowledgeIndex, KnowledgeIndexer, MemoryItem, MemoryRequest } from './memory/types.ts';
import { Policy, type Approver, type HookFailure, type PolicyObserver } from './policy.ts';
import { connectRemote, type RemoteOptions } from './remote.ts';
import { agentForSession } from './session-agent.ts';
import { AgentSession, type TurnResult } from './session.ts';
import { MemorySessionStore } from './sessions/memory.ts';
import { historyOf, transcript, TurnRecorder, type HistoryTurn } from './sessions/recorder.ts';
import { SessionStoreError, type SessionStore, type TurnRecord } from './sessions/types.ts';
import type { ResolvedAgent } from './types.ts';

export { envSecrets, fillRemoteSecrets, validateParams, type SecretResolver } from './bindings.ts';
export { AgentSession, type TurnResult } from './session.ts';

export interface AgentOptions {
  /** The harness to run on. */
  adapter: HarnessAdapter;
  /** Hook and guard handlers. Every handler the agent names must be registered. */
  handlers?: HandlerRegistry | undefined;
  /** Implementations of the agent's function tools (including tool-set tools), by name. */
  tools?: Record<string, ToolImplementation> | undefined;
  /** Stand-ins for tools by name, function, agent or remote alike, used instead of the implementation, sub-agent or remote agent (eval doubles). */
  doubles?: Record<string, ToolImplementation> | undefined;
  /** Decides guard `ask` verdicts. Without one, `ask` denies. */
  approve?: Approver | undefined;
  /** Fills `${secret:NAME}` placeholders. Defaults to environment variables. */
  secrets?: SecretResolver | undefined;
  /** Extension block appliers by block key, merged over the built-in `persona` and `emoji` ones. */
  extensions?: Record<string, ExtensionApplier> | undefined;
  /** Extension blocks the host deliberately ignores. Any other block without an applier is an error. */
  ignoreExtensions?: string[] | undefined;
  /** Render the prompt further with the session's params, after its `{{params...}}` templates are filled (SPEC.md §5.2). */
  renderPrompt?: ((prompt: string, params: Record<string, unknown>) => string) | undefined;
  onHookError?: ((failure: HookFailure) => void) | undefined;
  /** Sees every event the agent's sessions evaluate (and its sub-agents'), with each guard's verdict and each hook run. */
  observe?: PolicyObserver | undefined;
  /**
   * Telemetry and run tracking for every session. Default: `@agentspec/otel` when an OTLP endpoint
   * is configured and `@agentspec/mlops` when the file has an `mlops` block (see defaultInstrumentation).
   * `false` turns both off.
   */
  instrumentation?: Instrumentation[] | false | undefined;
  /** For loading by path: the registry for registry references. */
  registry?: RegistryResolver | undefined;
  /** For loading by path: the lock to hold references to (default: the sibling .lock file). */
  lock?: Lock | false | undefined;
  /** How remote agents (`type: agent` tools with `remote:`) are reached: a fetch, an MCP client. */
  remote?: RemoteOptions | undefined;
  /** Where sessions are kept. Default: a {@link MemorySessionStore} of this agent's own, which is not durable. */
  sessions?: SessionStore | undefined;
  /** Builds each knowledge part's search index. Default: {@link lexicalIndexer}. */
  knowledgeIndexer?: KnowledgeIndexer | undefined;
  /** Redacts a turn before it is stored, after filled secrets have been replaced by their placeholders. */
  redact?: ((turn: TurnRecord) => TurnRecord | Promise<TurnRecord>) | undefined;
  /** The clock memory retention is checked against. Default: the wall clock. */
  now?: () => Date;
}

export interface SessionOptions {
  params?: Record<string, unknown>;
  sessionId?: string;
  /** The session or crew run this one is started from, for telemetry. */
  parent?: SessionParent | undefined;
  /** Who the session is for: the ids `user`, `tenant` and `crew` memories are bound to. */
  identity?: Identity | undefined;
}

export interface ResumeOptions {
  /** Must match the identity the session started with, when given. */
  identity?: Identity | undefined;
  /** Resume even though the agent file or its lock changed since the session started. Off by default: such a session is refused. */
  allowChanged?: boolean | undefined;
}

/** The identities `memories` and `forget` act on: a user, a tenant, a crew run or one session. */
export type MemoryOwner = Identity & { session?: string };

/** What a crew adds to a member's session. */
export interface CrewSessionOptions extends SessionOptions {
  /** Appended to the prompt (a member's `overrides.prompt_append`). */
  promptAppend?: string | undefined;
  /** Extra tools, such as a lead's delegate tools. They pass through the agent's tool guards like its own. */
  tools?: BoundTool[] | undefined;
  /** Delegates for the harness to run as native sub-agents. */
  subagents?: SubAgentPlan[] | undefined;
}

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
}

export class Agent {
  readonly definition: ResolvedAgent;
  readonly adapter: HarnessAdapter;
  /** Where this agent's sessions are kept. */
  readonly sessions: SessionStore;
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
  ) {
    this.definition = definition;
    this.adapter = options.adapter;
    this.sessions = sessions;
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
    if (issues.length > 0) throw new UnsupportedFeatureError(options.adapter.id, issues);

    const missing = definition.tools.filter((t) => t.kind === 'function' && !options.tools?.[t.name] && !options.doubles?.[t.name]).map((t) => t.name);
    if (missing.length > 0) throw new BindingError(`no implementation for tool${missing.length > 1 ? 's' : ''} ${missing.map((m) => `"${m}"`).join(', ')}`);
    checkProviders(definition, options.handlers);
    const sessions = options.sessions ?? new MemorySessionStore();
    if (definition.session?.durable && !sessions.durable) {
      throw new BindingError(`agent "${definition.name}" asks for durable sessions (session.durable: true), but the session store is not durable`);
    }

    // Check every secret is available now; sessions fill their own copies, so the definition keeps its placeholders.
    for (const server of definition.mcp) fillSecrets(structuredClone(server), options.secrets ?? envSecrets);
    for (const tool of definition.tools) {
      if (tool.kind === 'remote' && !options.doubles?.[tool.name]) fillRemoteSecrets(structuredClone(tool.remote), options.secrets ?? envSecrets, `remote agent tool "${tool.name}"`);
    }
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
    return new Agent(definition, options, subAgents, appliers, sessions, indexes, composeObservers(options.observe, instrumented));
  }

  /** Start a session: validate params, run `on_session_start`, store the session, then open the harness session. */
  async startSession(options: CrewSessionOptions = {}): Promise<AgentSession> {
    const prepared = this.#prepare(options, []);
    const { plan } = prepared;
    const start = await plan.policy.evaluate('on_session_start', { params: plan.params, resumed: false });
    if (start.verdict === 'deny') throw new SessionDeniedError('on_session_start', start.reason);
    await this.sessions.create({
      id: plan.sessionId,
      agent: this.definition.name,
      params: plan.params,
      ...(this.definition.hash !== undefined ? { agentHash: this.definition.hash } : {}),
      ...(this.definition.lock !== undefined ? { lockHash: lockHash(this.definition.lock) } : {}),
      ...(options.identity !== undefined ? { identity: options.identity } : {}),
      ...(this.definition.session?.retention !== undefined ? { retention: this.definition.session.retention } : {}),
    });
    const harness = await this.adapter.createSession(plan);
    return this.#session(prepared, 0, false, harness);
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
    if (session.agent !== this.definition.name) throw new SessionResumeError(id, `it belongs to agent "${session.agent}"`);
    if (session.status === 'ended') throw new SessionResumeError(id, 'it has ended (an after_turn guard denied)');
    if (!options.allowChanged) {
      if (session.agentHash !== this.definition.hash) {
        throw new SessionResumeError(id, 'the agent file changed since it started; pass allowChanged to resume it anyway');
      }
      const lock = this.definition.lock !== undefined ? lockHash(this.definition.lock) : undefined;
      if (session.lockHash !== lock) throw new SessionResumeError(id, 'the lock changed since it started; pass allowChanged to resume it anyway');
    }
    if (options.identity !== undefined && JSON.stringify(sorted(options.identity)) !== JSON.stringify(sorted(session.identity ?? {}))) {
      throw new SessionResumeError(id, 'the identity differs from the one it started with');
    }
    const support = this.adapter.capabilities['sessions.resume'];
    if (support.support === 'unsupported') throw new UnsupportedFeatureError(this.adapter.id, [{ part: 'sessions.resume', pointer: '', message: support.note }]);
    const prepared = this.#prepare({ params: session.params, sessionId: id, identity: session.identity }, historyOf(turns));
    const start = await prepared.plan.policy.evaluate('on_session_start', { params: prepared.plan.params, resumed: true });
    if (start.verdict === 'deny') throw new SessionDeniedError('on_session_start', start.reason);
    const harness = await this.adapter.createSession(prepared.plan);
    return this.#session(prepared, turns.length, true, harness);
  }

  /**
   * Every item the agent's memories hold for an owner, by memory: how a user sees what the
   * agent remembers about them. A recall like any other: `after_recall` runs per memory, and a
   * denied memory's items are withheld.
   */
  async memories(owner: MemoryOwner): Promise<Record<string, MemoryItem[]>> {
    const out: Record<string, MemoryItem[]> = {};
    const policy = this.#adminPolicy();
    for (const [name, request] of this.#owned(owner)) {
      const items = await this.#options.handlers.getMemory(request.provider)!.list(request.request);
      checkMemoryScope(name, request.provider, request.request.scope, items);
      const decision = await policy.evaluate('after_recall', { items: items.map((item) => item.text), scope: request.request.scope.scope }, { memory: name });
      out[name] = decision.verdict === 'allow' ? items : [];
    }
    return out;
  }

  /**
   * Delete everything the agent's memories hold for an owner ("forget me"), or one memory's.
   * Returns the count deleted, by memory. A deletion the person asked for, not a recall or a
   * write: `on_memory_forget` runs hooks only, so nothing here can be blocked or altered.
   */
  async forget(owner: MemoryOwner, options: { memory?: string } = {}): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    const policy = this.#adminPolicy();
    for (const [name, request] of this.#owned(owner)) {
      if (options.memory !== undefined && options.memory !== name) continue;
      const count = await this.#options.handlers.getMemory(request.provider)!.forget(request.request);
      out[name] = count;
      await policy.evaluate('on_memory_forget', { scope: request.request.scope.scope, ids: 'all', count }, { memory: name });
    }
    return out;
  }

  /** A policy for the administrative memory API, which runs outside any one session. */
  #adminPolicy(): Policy {
    return new Policy(this.definition, { id: randomUUID(), agent: this.definition.name, params: {} }, {
      handlers: this.#options.handlers,
      approve: this.#options.approve,
      onHookError: this.#options.onHookError,
      observe: this.#options.observe,
    });
  }

  /** The memories whose scope the owner names (user, tenant, crew or session), with the request that reaches them. */
  #owned(owner: MemoryOwner): [string, { provider: string; request: MemoryRequest }][] {
    const secrets = this.#options.secrets ?? envSecrets;
    return this.definition.memory.flatMap((memory) => {
      const id = memory.scope === 'agent' ? undefined : owner[memory.scope];
      if (id === undefined || id === '') return [];
      const request: MemoryRequest = { memory: memory.name, agent: this.definition.name, scope: { scope: memory.scope, id }, config: fillDeep(memory.with, secrets, `memory "${memory.name}"`) };
      if (memory.retentionMs !== undefined) request.retentionMs = memory.retentionMs;
      return [[memory.name, { provider: memory.provider, request }]];
    });
  }

  #session(prepared: Prepared, turns: number, resumed: boolean, harness: Awaited<ReturnType<HarnessAdapter['createSession']>>): AgentSession {
    return new AgentSession(prepared.plan.sessionId, prepared.plan.policy, harness, {
      store: this.sessions,
      sources: prepared.sources,
      recorder: prepared.recorder,
      filled: prepared.filled,
      redact: this.#options.redact,
      turns,
      resumed,
    });
  }

  /**
   * The session plan a harness would be given, without running any event or opening a
   * session. A crew uses it to hand a delegate to its lead's harness as a native sub-agent;
   * the caller then owns the plan's policy events.
   */
  plan(options: CrewSessionOptions = {}): SessionPlan {
    return this.#prepare(options, []).plan;
  }

  #prepare(options: CrewSessionOptions, history: HistoryTurn[]): Prepared {
    const params = validateParams(this.definition, options.params ?? {});
    // Templates filled and when: applied once, here: the harness only ever sees this view.
    const definition = agentForSession(this.definition, params, this.#options.handlers.catalog());
    const sessionId = options.sessionId ?? randomUUID();
    const recorder = new TurnRecorder();
    const session = { id: sessionId, agent: definition.name, params, ...(options.parent ? { parent: options.parent } : {}) };
    const policy = new Policy(definition, session, {
      handlers: this.#options.handlers,
      approve: this.#options.approve,
      onHookError: this.#options.onHookError,
      observe: composeObservers(recorder.observe.bind(recorder), this.#observe),
    });
    const { resolver, filled } = trackSecrets(this.#options.secrets ?? envSecrets);
    const sources = new SessionSources({
      agent: definition,
      handlers: this.#options.handlers,
      indexes: this.#indexes,
      identity: options.identity ?? {},
      sessionId,
      policy,
      secrets: resolver,
      ...(this.#options.now ? { now: this.#options.now } : {}),
    });
    let prompt = this.#prompt(definition, params);
    if (options.promptAppend) prompt = `${prompt}\n\n${options.promptAppend}`;
    // A harness that cannot be seeded with prior messages gets them as a prompt section.
    let seed = history;
    if (history.length > 0 && this.adapter.capabilities['sessions.resume'].support !== 'native') {
      prompt = `${prompt}\n\n${transcript(history)}`;
      seed = [];
    }
    const tools = [...this.#tools(definition, sessionId, params, resolver), ...sources.tools(), ...(options.tools ?? [])];
    const names = new Set<string>();
    for (const tool of tools) {
      if (names.has(tool.name)) throw new BindingError(`tool "${tool.name}" is defined twice (a memory or knowledge source generates it too)`);
      names.add(tool.name);
    }
    const plan: SessionPlan = {
      agent: definition,
      sessionId,
      prompt,
      model: definition.model,
      params,
      tools,
      mcp: definition.mcp.map((server) => fillSecrets(structuredClone(server), resolver)),
      skills: definition.skills,
      gate: gate(policy),
      policy,
      subagents: options.subagents ?? [],
      history: seed,
    };
    return { plan, sources, recorder, filled };
  }

  /** Run one prompt in a fresh session and close it. */
  async run(input: string, options: SessionOptions = {}): Promise<TurnResult> {
    const session = await this.startSession(options);
    try {
      return await session.turn(input);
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

  #tools(definition: ResolvedAgent, sessionId: string, params: Record<string, unknown>, secrets: SecretResolver): BoundTool[] {
    return definition.tools.map((tool): BoundTool => {
      const double = this.#options.doubles?.[tool.name];
      if (tool.kind === 'function' || double) {
        const impl = double ?? this.#options.tools![tool.name]!;
        return {
          name: tool.name,
          description: tool.description,
          parameters: tool.kind === 'function' ? tool.parameters : { type: 'object', properties: { prompt: { type: 'string', description: 'The task.' } }, required: ['prompt'] },
          kind: tool.kind === 'function' ? 'function' : 'agent',
          ...(tool.kind === 'function' && tool.mcp !== undefined ? { mcp: tool.mcp } : {}),
          invoke: async (args, signal) => toText(await impl(args, { sessionId, agent: this.definition.name, params, signal })),
        };
      }
      if (tool.kind === 'remote') {
        const spec = fillRemoteSecrets(structuredClone(tool.remote), secrets, `remote agent tool "${tool.name}"`);
        const remoteOptions = this.#options.remote;
        return {
          name: tool.name,
          description: tool.description,
          kind: 'agent',
          parameters: { type: 'object', properties: { prompt: { type: 'string', description: 'The task for the remote agent.' } }, required: ['prompt'] },
          invoke: async (args, signal) => {
            // Each call is a fresh conversation with the remote agent, like a sub-agent tool.
            const connection = await connectRemote(spec, remoteOptions);
            try {
              return (await connection.send(String(args.prompt ?? ''), { signal })).text;
            } finally {
              await connection.close();
            }
          },
        };
      }
      const sub = this.#subAgents.get(tool.name)!;
      const subParams = Object.keys(tool.agent.params).length > 0;
      return {
        name: tool.name,
        description: tool.description,
        kind: 'agent',
        parameters: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'The task for the sub-agent.' },
            ...(subParams ? { params: { type: 'object', properties: tool.agent.params } } : {}),
          },
          required: ['prompt'],
        },
        invoke: async (args) => {
          const params = (args.params as Record<string, unknown> | undefined) ?? {};
          const result = await sub.run(String(args.prompt ?? ''), { params, parent: { id: sessionId, tool: tool.name } });
          return result.status === 'ok' ? result.text : `[sub-agent ${tool.name}: ${result.reason}]`;
        },
      };
    });
  }
}

function gate(policy: Policy): ToolCallGate {
  const subject = (call: { tool: string; mcp?: string }) => (call.mcp !== undefined ? { tool: call.tool, mcp: call.mcp } : { tool: call.tool });
  return {
    async before(call) {
      const d = await policy.evaluate('before_tool_call', { args: call.args }, subject(call));
      return d.verdict === 'allow' ? { allowed: true } : { allowed: false, reason: d.reason ?? 'denied' };
    },
    async after(call, result, isError) {
      const d = await policy.evaluate('after_tool_call', { args: call.args, result, isError }, subject(call));
      return d.verdict === 'allow' ? { allowed: true } : { allowed: false, reason: d.reason ?? 'denied' };
    },
  };
}

/** Text a tool result is sent to the model as. */
export function toText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  return JSON.stringify(value);
}

/** The message a model receives in place of a denied call or withheld result. */
export function deniedMessage(event: 'before_tool_call' | 'after_tool_call', reason: string | undefined): string {
  return event === 'before_tool_call'
    ? `Tool call denied: ${reason ?? 'denied by policy'}`
    : `Tool result withheld: ${reason ?? 'denied by policy'}`;
}

/** The hash a session records of the lock its agent was held to. */
function lockHash(lock: Lock): string {
  return `sha256-${createHash('sha256').update(serializeLock(lock)).digest('hex')}`;
}

function sorted(identity: Identity): Record<string, string> {
  return Object.fromEntries(Object.entries(identity).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)));
}
