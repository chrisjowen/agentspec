import { randomUUID } from 'node:crypto';
import type { Lock, RegistryResolver } from 'agentspec';
import type {
  BoundTool,
  HarnessAdapter,
  HarnessSession,
  HarnessTurn,
  SessionPlan,
  SubAgentPlan,
  TokenUsage,
  ToolImplementation,
} from './adapter.ts';
import { IO_PARTS, unsupportedIssues } from './capabilities.ts';
import { BindingError, MediaError, SessionDeniedError, UnsupportedFeatureError, type UnsupportedIssue } from './errors.ts';
import { defaultExtensionAppliers, type ExtensionApplier } from './extensions.ts';
import { HandlerRegistry, type SessionParent } from './handlers.ts';
import { agentBlocks, bindInstrumentation, composeObservers, resolveInstrumentation, type Instrumentation } from './instrumentation.ts';
import { loadAgent } from './load.ts';
import { checkParts, fetchParts, fileParts, mediaOf, normaliseInput, textOf, type MediaFetcher, type Part, type TurnInput } from './media.ts';
import { describeParams, validateParams } from './params.ts';
import { Policy, type Approver, type HookFailure, type PolicyObserver } from './policy.ts';
import type { RemoteOptions } from './remote.ts';
import { agentForSession } from './session-agent.ts';
import { bindTools, toolGate } from './tools.ts';
import type { IoSpec, McpServerSpec, RemoteSpec, ResolvedAgent } from './types.ts';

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
  /**
   * Fetches URL parts (agent/v1 §5.4), after `before_turn` guards have seen the URL. Without
   * one, a URL part in a turn or a tool result is refused with `MediaError`.
   */
  fetchMedia?: MediaFetcher | undefined;
}

export interface SessionOptions {
  params?: Record<string, unknown>;
  sessionId?: string;
  /** The session or crew run this one is started from, for telemetry. */
  parent?: SessionParent | undefined;
}

/** What a crew adds to a member's session. */
export interface CrewSessionOptions extends SessionOptions {
  /** Appended to the prompt (a member's `overrides.prompt_append`). */
  promptAppend?: string | undefined;
  /** Extra tools, such as a lead's delegate tools. They pass through the agent's tool guards like its own. */
  tools?: BoundTool[] | undefined;
  /** Delegates for the harness to run as native sub-agents. */
  subagents?: SubAgentPlan[] | undefined;
}

export type TurnResult =
  /** `text` is the response's text parts joined; `parts` is the whole response, in order. */
  | { status: 'ok'; text: string; parts: Part[]; ended: boolean; costUsd?: number; usage?: TokenUsage }
  /** A `before_turn` guard denied the input; the harness never saw it. */
  | { status: 'denied'; event: 'before_turn'; reason: string; ended: boolean }
  /** A `before_response` guard withheld the response, or (`io`) it had a part outside `io.output`. */
  | { status: 'withheld'; event: 'before_response' | 'io'; reason: string; ended: boolean };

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
    // The core enforces io itself, so no adapter can drop media it cannot carry.
    const io = unsupportedIssues(definition, options.adapter.capabilities).filter((issue) => (IO_PARTS as readonly string[]).includes(issue.part));
    issues.push(...io);
    if (issues.length > 0) throw new UnsupportedFeatureError(options.adapter.id, issues);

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
    const plan = this.plan(options);
    const start = await plan.policy.evaluate('on_session_start', { params: plan.params });
    if (start.verdict === 'deny') throw new SessionDeniedError('on_session_start', start.reason);
    const harness = await this.adapter.createSession(plan);
    return new AgentSession(plan.sessionId, plan.policy, harness, { io: this.definition.io, harness: this.adapter.id, fetchMedia: this.#options.fetchMedia });
  }

  /**
   * The session plan a harness would be given, without running any event or opening a
   * session. A crew uses it to hand a delegate to its lead's harness as a native sub-agent;
   * the caller then owns the plan's policy events.
   */
  plan(options: CrewSessionOptions = {}): SessionPlan {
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
    const prompt = this.#prompt(definition, described);
    const tools = [...this.#tools(definition, sessionId, params), ...(options.tools ?? [])];
    return {
      agent: definition,
      sessionId,
      prompt: options.promptAppend ? `${prompt}\n\n${options.promptAppend}` : prompt,
      model: definition.model,
      params,
      tools,
      mcp: definition.mcp.map((server) => fillSecrets(structuredClone(server), this.#options.secrets ?? envSecrets)),
      skills: definition.skills,
      gate: toolGate(policy, tools),
      policy,
      subagents: options.subagents ?? [],
    };
  }

  /** Run one prompt in a fresh session and close it. */
  async run(input: TurnInput, options: SessionOptions = {}): Promise<TurnResult> {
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

  #tools(definition: ResolvedAgent, sessionId: string, params: Record<string, unknown>): BoundTool[] {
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
      runSubAgent: async (name, prompt, subParams) => {
        const result = await this.#subAgents.get(name)!.run(prompt, { params: subParams, parent: { id: sessionId, tool: name } });
        return result.status === 'ok' ? result.parts : [{ type: 'text', text: `[sub-agent ${name}: ${result.reason}]` }];
      },
    });
  }
}

/** What a session holds its turns to. */
interface TurnRules {
  io: IoSpec;
  /** The adapter id, for errors. */
  harness: string;
  fetchMedia?: MediaFetcher | undefined;
}

export class AgentSession {
  readonly id: string;
  readonly policy: Policy;
  readonly #harness: HarnessSession;
  #ended = false;
  #closed = false;

  readonly #rules: TurnRules;

  constructor(id: string, policy: Policy, harness: HarnessSession, rules: TurnRules = { io: { input: { text: true }, output: { text: true } }, harness: 'harness' }) {
    this.id = id;
    this.policy = policy;
    this.#harness = harness;
    this.#rules = rules;
  }

  /** True once an `after_turn` guard has denied: no further turns run. */
  get ended(): boolean {
    return this.#ended;
  }

  /**
   * Process one user turn through `before_turn`, the harness, `before_response` and `after_turn`.
   * A part outside `io.input` throws `MediaError` before anything runs (agent/v1 §5.4).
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
    const responseParts: Part[] = turn.parts ?? [{ type: 'text', text: turn.text }];
    const responseText = turn.parts ? textOf(turn.parts) : turn.text;
    const outside = checkParts(this.#rules.io.output, responseParts, 'response (io.output)');
    if (outside.length > 0) {
      await this.#afterTurn(text, undefined, turn.costUsd, turn.usage);
      return { status: 'withheld', event: 'io', reason: outside.join('; '), ended: this.#ended };
    }

    const out = mediaOf(responseParts);
    const response = await this.policy.evaluate('before_response', { input: text, response: responseText, ...out.data }, out.media ? { media: out.media } : {});
    await this.#afterTurn(text, response.verdict === 'allow' ? responseText : undefined, turn.costUsd, turn.usage);
    if (response.verdict === 'deny') {
      return { status: 'withheld', event: 'before_response', reason: response.reason ?? 'withheld', ended: this.#ended };
    }
    return {
      status: 'ok',
      text: responseText,
      parts: responseParts,
      ended: this.#ended,
      ...(turn.costUsd !== undefined ? { costUsd: turn.costUsd } : {}),
      ...(turn.usage !== undefined ? { usage: turn.usage } : {}),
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
