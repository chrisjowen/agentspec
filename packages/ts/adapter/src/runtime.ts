import { randomUUID } from 'node:crypto';
import type { Lock, RegistryResolver } from 'agentspec';
import type { BoundTool, HarnessAdapter, SessionPlan, SubAgentPlan, ToolImplementation } from './adapter.ts';
import { budgetIssues, CORE_PARTS, unsupportedIssues, type Support } from './capabilities.ts';
import { ContextManager, type Summarizer } from './context.ts';
import { BindingError, SessionDeniedError, UnsupportedFeatureError, type UnsupportedIssue } from './errors.ts';
import { defaultExtensionAppliers, type ExtensionApplier } from './extensions.ts';
import { ModelFallback } from './fallback.ts';
import { HandlerRegistry, type SessionParent } from './handlers.ts';
import { agentBlocks, bindInstrumentation, composeObservers, resolveInstrumentation, type Instrumentation } from './instrumentation.ts';
import { SessionMeter, tightenLimits, type LimitCap } from './limits.ts';
import { loadAgent } from './load.ts';
import { checkParts, fetchParts, fileParts, mediaOf, normaliseInput, textOf, type MediaFetcher, type Part, type TurnInput } from './media.ts';
import { describeParams, validateParams } from './params.ts';
import { answer, produce, sessionOutput, type SessionOutput } from './output.ts';
import { Policy, type Approver, type HookFailure, type PolicyObserver } from './policy.ts';
import type { RemoteOptions } from './remote.ts';
import { agentForSession } from './session-agent.ts';
import { AgentSession, type TurnResult } from './session.ts';
import { bindTools, toolGate } from './tools.ts';
import type { McpServerSpec, RemoteSpec, ResolvedAgent } from './types.ts';

export { AgentSession, type TurnResult, type TurnRules } from './session.ts';
export { deniedMessage, toText } from './tools.ts';
export { validateParams } from './params.ts';

/** Looks up a secret by name. Returns undefined when the secret is not available. */
export type SecretResolver = (name: string) => string | undefined;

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
  /** Summarisers by name, for `model.context.summarizer.handler` (§5.7). Every one the agent names must be registered. */
  summarizers?: Record<string, Summarizer> | undefined;
  /**
   * Fetches URL parts (agent/v1 §5.5), after `before_turn` guards have seen the URL. Without
   * one, a URL part in a turn or a tool result is refused with `MediaError`.
   */
  fetchMedia?: MediaFetcher | undefined;
}

export interface SessionOptions {
  params?: Record<string, unknown>;
  sessionId?: string;
  /** The session or crew run this one is started from, for telemetry. */
  parent?: SessionParent | undefined;
  /** Aborts the turn, e.g. a calling session's own wall-clock limit, for a sub-agent run. */
  signal?: AbortSignal;
}

/** What a crew adds to a member's session. */
export interface CrewSessionOptions extends SessionOptions {
  /** Appended to the prompt (a member's `overrides.prompt_append`). */
  promptAppend?: string | undefined;
  /** Extra tools, such as a lead's delegate tools. They pass through the agent's tool guards like its own. */
  tools?: BoundTool[] | undefined;
  /** Delegates for the harness to run as native sub-agents. */
  subagents?: SubAgentPlan[] | undefined;
  /** Tighter limits (a member's or template's `overrides.limits`): each cap applies as the smaller of it and the agent's. */
  limits?: Partial<Record<LimitCap, number>> | undefined;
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

export class Agent {
  readonly definition: ResolvedAgent;
  readonly adapter: HarnessAdapter;
  readonly #options: BoundOptions;
  readonly #subAgents: Map<string, Agent>;
  readonly #appliers: Record<string, ExtensionApplier>;
  readonly #observe: PolicyObserver | undefined;

  private constructor(
    definition: ResolvedAgent,
    options: BoundOptions,
    subAgents: Map<string, Agent>,
    appliers: Record<string, ExtensionApplier>,
    observe: PolicyObserver | undefined,
  ) {
    this.definition = definition;
    this.adapter = options.adapter;
    this.#options = options;
    this.#subAgents = subAgents;
    this.#appliers = appliers;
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
    if (issues.length > 0) throw new UnsupportedFeatureError(options.adapter.id, issues);

    const summarizer = definition.model?.context?.summarizer;
    if (summarizer && 'handler' in summarizer && !options.summarizers?.[summarizer.handler]) {
      throw new BindingError(`no summariser "${summarizer.handler}" (model.context.summarizer.handler) is registered`);
    }
    const missing = definition.tools.filter((t) => t.kind === 'function' && !options.tools?.[t.name] && !options.doubles?.[t.name]).map((t) => t.name);
    if (missing.length > 0) throw new BindingError(`no implementation for tool${missing.length > 1 ? 's' : ''} ${missing.map((m) => `"${m}"`).join(', ')}`);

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
    return new Agent(definition, options, subAgents, appliers, composeObservers(options.observe, instrumented));
  }

  /** Start a session: validate params, run `on_session_start`, then open the harness session. */
  async startSession(options: CrewSessionOptions = {}): Promise<AgentSession> {
    const output = this.sessionOutput();
    const plan = this.plan(options, output);
    const start = await plan.policy.evaluate('on_session_start', { params: plan.params });
    if (start.verdict === 'deny') throw new SessionDeniedError('on_session_start', start.reason);
    const harness = await this.adapter.createSession(plan);
    return new AgentSession(plan.sessionId, plan.policy, harness, plan.limits, plan.fallback, output, { io: this.definition.io, harness: this.adapter.id, fetchMedia: this.#options.fetchMedia });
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
   * session. A crew uses it to hand a delegate to its lead's harness as a native sub-agent;
   * the caller then owns the plan's policy events.
   */
  plan(options: CrewSessionOptions = {}, output: SessionOutput | undefined = this.sessionOutput()): SessionPlan {
    const params = validateParams(this.definition, options.params ?? {});
    // File params are described, never inlined, wherever params reach text or guards (SPEC.md §5.1).
    const described = describeParams(this.definition, params, options.params ?? {});
    // Templates filled and when: applied once, here: the harness only ever sees this view.
    const definition = agentForSession(this.definition, described, this.#options.handlers.catalog());
    const sessionId = options.sessionId ?? randomUUID();
    const session = { id: sessionId, agent: definition.name, params: described, ...(options.parent ? { parent: options.parent } : {}) };
    const policy = new Policy(definition, session, {
      handlers: this.#options.handlers,
      approve: this.#options.approve,
      onHookError: this.#options.onHookError,
      observe: this.#observe,
    });
    const prompt = [this.#prompt(definition, described), options.promptAppend, output?.prompt].filter(Boolean).join('\n\n');
    const limits = tightenLimits(definition.limits, options.limits);
    const budget = budgetIssues(limits, this.adapter.crew);
    if (budget.length > 0) throw new UnsupportedFeatureError(this.adapter.id, budget);
    const meter = new SessionMeter(limits, policy);
    const model = definition.model;
    const tools = [...this.#tools(definition, sessionId, params, meter), ...(options.tools ?? []), ...(output?.tool ? [output.tool] : [])];
    return {
      agent: definition,
      sessionId,
      prompt,
      model: definition.model,
      params,
      tools,
      mcp: definition.mcp.map((server) => fillSecrets(structuredClone(server), this.#options.secrets ?? envSecrets)),
      skills: definition.skills,
      gate: toolGate(policy, tools, meter),
      policy,
      subagents: options.subagents ?? [],
      limits: meter,
      fallback: new ModelFallback(model, policy, tools.length > 0 || definition.mcp.length > 0),
      context: model?.context ? new ContextManager(model.context, policy, this.#options.summarizers ?? {}) : undefined,
      ...(output ? { output: output.plan } : {}),
    };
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

  #tools(definition: ResolvedAgent, sessionId: string, params: Record<string, unknown>, meter: SessionMeter): BoundTool[] {
    const secrets = this.#options.secrets ?? envSecrets;
    const remotes = new Map<string, RemoteSpec>();
    for (const tool of definition.tools) {
      if (tool.kind === 'remote') remotes.set(tool.name, fillRemoteSecrets(structuredClone(tool.remote), secrets, `remote agent tool "${tool.name}"`));
    }
    return bindTools(definition.tools, {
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
      runSubAgent: async (name, prompt, subParams, signal) => {
        const result = await this.#subAgents.get(name)!.run(prompt, { params: subParams, parent: { id: sessionId, tool: name }, ...(signal ? { signal } : {}) });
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

export const envSecrets: SecretResolver = (name) => process.env[name];
const PLACEHOLDER = /\$\{secret:([A-Z][A-Z0-9_]*)\}/g;

function fill(value: string, secrets: SecretResolver, where: string): string {
  return value.replace(PLACEHOLDER, (_, name: string) => {
    const secret = secrets(name);
    if (secret === undefined) throw new BindingError(`secret ${name} (used by ${where}) is not available`);
    return secret;
  });
}

/** Fill a remote agent's `${secret:NAME}` placeholders in place. */
export function fillRemoteSecrets(remote: RemoteSpec, secrets: SecretResolver, where: string): RemoteSpec {
  for (const key of ['card', 'url', 'bearer'] as const) {
    const value = remote[key];
    if (value !== undefined) remote[key] = fill(value, secrets, where);
  }
  for (const key of Object.keys(remote.headers)) remote.headers[key] = fill(remote.headers[key]!, secrets, where);
  return remote;
}

function fillSecrets(server: McpServerSpec, secrets: SecretResolver): McpServerSpec {
  const where = `mcp server "${server.name}"`;
  if (server.transport === 'http') {
    server.url = fill(server.url, secrets, where);
    for (const key of Object.keys(server.headers)) server.headers[key] = fill(server.headers[key]!, secrets, where);
  } else {
    server.command = fill(server.command, secrets, where);
    server.args = server.args.map((a) => fill(a, secrets, where));
    for (const key of Object.keys(server.env)) server.env[key] = fill(server.env[key]!, secrets, where);
  }
  return server;
}
