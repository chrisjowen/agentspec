import { randomUUID } from 'node:crypto';
import { relative, sep } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { urlHost, type Lock, type RegistryResolver } from 'agentspec';
import type {
  BoundTool,
  HarnessAdapter,
  HarnessSession,
  SessionPlan,
  SubAgentPlan,
  TokenUsage,
  ToolCallGate,
  ToolCallInfo,
  ToolImplementation,
} from './adapter.ts';
import { unsupportedIssues, workspaceNotices } from './capabilities.ts';
import { BindingError, ParamsError, SessionDeniedError, UnsupportedFeatureError, type UnsupportedIssue } from './errors.ts';
import { defaultExtensionAppliers, type ExtensionApplier } from './extensions.ts';
import { HandlerRegistry, type SessionParent } from './handlers.ts';
import { agentBlocks, bindInstrumentation, composeObservers, resolveInstrumentation, type Instrumentation } from './instrumentation.ts';
import { loadAgent } from './load.ts';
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
import { connectRemote, type RemoteOptions } from './remote.ts';
import { agentForSession } from './session-agent.ts';
import type { McpServerSpec, ResolvedAgent, WorkspaceSpec } from './types.ts';
import { argumentsOf, WorkspaceGuard, type CallTargets, type ToolArguments } from './workspace.ts';

export { envSecrets, fillRemoteSecrets, type SecretResolver } from './preflight.ts';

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
  /** Supplies declared environment values (`${env:NAME}`, agent/v1 §10.2). Defaults to environment variables, then the declared default. */
  environment?: EnvironmentResolver | undefined;
  /** The secrets each function-tool binding needs, by tool name: the tool registry's half of agent/v1 §10.1. */
  toolSecrets?: Record<string, string[]> | undefined;
  /** The root a declared workspace is relative to (a worktree, a temp dir). Default the process's working directory. */
  workspaceRoot?: string | undefined;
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
}

export interface SessionOptions {
  params?: Record<string, unknown>;
  sessionId?: string;
  /** The session or crew run this one is started from, for telemetry. */
  parent?: SessionParent | undefined;
  /**
   * Where this session's workspace is rooted, boundaries a parent agent or a crew grants on
   * top of the agent's own (the effective boundary is their intersection, agent/v1 §6.6),
   * `cwd`: the working directory a crew or parent's override explicitly wrote, relative to
   * `root`, which then wins over the agent's own declared `workspace.cwd`; and `inheritedCwd`:
   * a parent's own effective cwd, used only as a fallback when this agent declares no
   * `workspace.cwd` of its own (a sub-agent otherwise keeps its own).
   */
  workspace?: { root?: string | undefined; boundaries?: WorkspaceSpec[] | undefined; cwd?: string | undefined; inheritedCwd?: string | undefined } | undefined;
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
  | { status: 'ok'; text: string; ended: boolean; costUsd?: number; usage?: TokenUsage }
  /** A `before_turn` guard denied the input; the harness never saw it. */
  | { status: 'denied'; event: 'before_turn'; reason: string; ended: boolean }
  /** A `before_response` guard withheld the response. */
  | { status: 'withheld'; event: 'before_response'; reason: string; ended: boolean };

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
  /** What the operator should know: workspace parts a `best_effort` workspace leaves unenforced, and parts an optional secret disabled. */
  readonly notices: UnsupportedIssue[];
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
    notices: UnsupportedIssue[],
  ) {
    this.definition = definition;
    this.adapter = options.adapter;
    this.notices = notices;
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
    // A workspace the harness cannot enforce is refused here too, whatever the adapter's own prepare checks: never silently weakened.
    issues.push(...unsupportedIssues(definition, options.adapter.capabilities).filter((issue) => issue.part.startsWith('workspace.')));
    if (issues.length > 0) throw new UnsupportedFeatureError(options.adapter.id, issues);

    const missing = definition.tools.filter((t) => t.kind === 'function' && !options.tools?.[t.name] && !options.doubles?.[t.name]).map((t) => t.name);
    if (missing.length > 0) throw new BindingError(`no implementation for tool${missing.length > 1 ? 's' : ''} ${missing.map((m) => `"${m}"`).join(', ')}`);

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
    const notices = [
      ...workspaceNotices(definition, options.adapter.capabilities),
      ...[...checked.disabled].map(([part, reason]) => ({ part, pointer: `/${part.replace('.', '/')}`, message: `disabled: ${reason}` })),
    ];
    return new Agent(definition, options, subAgents, appliers, composeObservers(options.observe, instrumented), notices);
  }

  get #needs(): Needs {
    return needsOf(this.#options);
  }

  /** Start a session: validate params, run `on_session_start`, then open the harness session. */
  async startSession(options: CrewSessionOptions = {}): Promise<AgentSession> {
    const plan = this.plan(options);
    const start = await plan.policy.evaluate('on_session_start', { params: plan.params });
    if (start.verdict === 'deny') throw new SessionDeniedError('on_session_start', start.reason);
    const harness = await this.adapter.createSession(plan);
    return new AgentSession(plan.sessionId, plan.policy, harness);
  }

  /**
   * The session plan a harness would be given, without running any event or opening a
   * session. A crew uses it to hand a delegate to its lead's harness as a native sub-agent;
   * the caller then owns the plan's policy events.
   */
  plan(options: CrewSessionOptions = {}): SessionPlan {
    // Pre-flight again, before on_session_start: a secret can go away between bind and session.
    const { disabled } = assertPreflight(this.definition, this.#needs);
    const params = validateParams(this.definition, options.params ?? {});
    // Templates filled and when: applied once, here: the harness only ever sees this view.
    const definition = agentForSession(this.definition, params, this.#options.handlers.catalog());
    const sessionId = options.sessionId ?? randomUUID();
    const session = { id: sessionId, agent: definition.name, params, ...(options.parent ? { parent: options.parent } : {}) };
    const workspace = new WorkspaceGuard(
      options.workspace?.root ?? this.#options.workspaceRoot ?? process.cwd(),
      [...(this.definition.workspace ? [this.definition.workspace] : []), ...(options.workspace?.boundaries ?? [])],
      options.workspace?.cwd ?? (this.definition.workspace ? undefined : options.workspace?.inheritedCwd),
    );
    const policy = new Policy(definition, session, {
      handlers: this.#options.handlers,
      approve: this.#options.approve,
      onHookError: this.#options.onHookError,
      observe: this.#observe,
    });
    const prompt = this.#prompt(definition, params);
    const tools = [...this.#tools(definition, sessionId, params, workspace, disabled), ...(options.tools ?? [])];
    const bounded = workspace.boundaries.length > 0;
    return {
      agent: definition,
      sessionId,
      prompt: options.promptAppend ? `${prompt}\n\n${options.promptAppend}` : prompt,
      model: definition.model,
      params,
      tools,
      mcp: definition.mcp
        .filter((server) => !disabled.has(`mcp.${server.name}`) && (server.transport !== 'http' || !bounded || workspace.allowsUrl(server.url)))
        .map((server) => {
          const filled = fillServer(structuredClone(server), this.#needs, this.definition.environment);
          if (filled.transport === 'stdio' && bounded) filled.cwd = workspace.cwd;
          return filled;
        }),
      skills: definition.skills,
      gate: gate(policy, workspace, tools, this.adapter.toolArguments),
      policy,
      subagents: options.subagents ?? [],
      ...(bounded ? { workspace: { root: workspace.root, cwd: workspace.cwd } } : {}),
    };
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

  #tools(definition: ResolvedAgent, sessionId: string, params: Record<string, unknown>, workspace: WorkspaceGuard, disabled: Map<string, string>): BoundTool[] {
    const enabled = definition.tools.filter((tool) => !disabled.has(tool.kind === 'function' ? tool.part : `tools.${tool.name}`));
    return enabled.map((tool): BoundTool => {
      const double = this.#options.doubles?.[tool.name];
      if (tool.kind === 'function' || double) {
        const impl = double ?? this.#options.tools![tool.name]!;
        const exposed = tool.kind === 'function' ? exposedTo(this.definition, tool.part, this.#needs) : {};
        return {
          name: tool.name,
          description: tool.description,
          parameters: tool.kind === 'function' ? tool.parameters : { type: 'object', properties: { prompt: { type: 'string', description: 'The task.' } }, required: ['prompt'] },
          kind: tool.kind === 'function' ? 'function' : 'agent',
          ...(tool.kind === 'function' && tool.mcp !== undefined ? { mcp: tool.mcp } : {}),
          invoke: async (args, signal) => toText(await impl(args, { sessionId, agent: this.definition.name, params, signal, ...exposed })),
        };
      }
      if (tool.kind === 'remote') {
        const spec = fillRemoteSecrets(structuredClone(tool.remote), this.#needs.secrets, `remote agent tool "${tool.name}"`, this.#needs, this.definition.environment);
        const endpoint = spec.card ?? spec.url;
        const blocked = workspace.boundaries.length > 0 && endpoint !== undefined && !workspace.allowsUrl(endpoint);
        const remoteOptions = this.#options.remote;
        return {
          name: tool.name,
          description: tool.description,
          kind: 'agent',
          parameters: { type: 'object', properties: { prompt: { type: 'string', description: 'The task for the remote agent.' } }, required: ['prompt'] },
          invoke: async (args, signal) => {
            if (blocked) return `[remote agent ${tool.name}: workspace: ${new URL(endpoint).host} is not on the network allow-list]`;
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
          // A sub-agent works under its parent's root, never with a wider boundary than the parent's.
          const result = await sub.run(String(args.prompt ?? ''), {
            params: (args.params as Record<string, unknown> | undefined) ?? {},
            parent: { id: sessionId, tool: tool.name },
            workspace: { root: workspace.root, boundaries: workspace.boundaries, inheritedCwd: relative(workspace.root, workspace.cwd).split(sep).join('/') },
          });
          return result.status === 'ok' ? result.text : `[sub-agent ${tool.name}: ${result.reason}]`;
        },
      };
    });
  }
}

export class AgentSession {
  readonly id: string;
  readonly policy: Policy;
  readonly #harness: HarnessSession;
  #ended = false;
  #closed = false;

  constructor(id: string, policy: Policy, harness: HarnessSession) {
    this.id = id;
    this.policy = policy;
    this.#harness = harness;
  }

  /** True once an `after_turn` guard has denied: no further turns run. */
  get ended(): boolean {
    return this.#ended;
  }

  /** Process one user turn through `before_turn`, the harness, `before_response` and `after_turn`. */
  async turn(input: string): Promise<TurnResult> {
    if (this.#ended || this.#closed) throw new SessionDeniedError('after_turn', 'the session has ended');
    const before = await this.policy.evaluate('before_turn', { input });
    if (before.verdict === 'deny') return { status: 'denied', event: 'before_turn', reason: before.reason ?? 'denied', ended: false };

    const { text, costUsd, usage } = await this.#harness.send(input);
    const response = await this.policy.evaluate('before_response', { input, response: text });
    const spent = { ...(costUsd !== undefined ? { costUsd } : {}), ...(usage !== undefined ? { usage } : {}) };
    const after = await this.policy.evaluate('after_turn', { input, response: response.verdict === 'allow' ? text : undefined, ...spent });
    if (after.verdict === 'deny') this.#ended = true;
    if (response.verdict === 'deny') {
      return { status: 'withheld', event: 'before_response', reason: response.reason ?? 'withheld', ended: this.#ended };
    }
    return { status: 'ok', text, ended: this.#ended, ...spent };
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

/**
 * Report a session's tool calls to its policy. The workspace guard runs first, as a runtime
 * layer: it reads the call's path and URL arguments (from a function tool's `format: path` and
 * `format: uri` parameters, or the harness's description of a built-in) and its denial is final.
 */
function gate(policy: Policy, workspace: WorkspaceGuard, tools: BoundTool[], builtins: Record<string, ToolArguments> = {}): ToolCallGate {
  const own = new Map(tools.map((t) => [t.name, argumentsOf(t.parameters)]));
  const describe = (call: ToolCallInfo) => (call.mcp === undefined ? own.get(call.tool) : undefined) ?? builtins[call.harnessName] ?? builtins[call.tool];
  const subject = (call: ToolCallInfo, targets: CallTargets) => ({
    tool: call.tool,
    ...(call.mcp !== undefined ? { mcp: call.mcp } : {}),
    paths: targets.paths.filter((p) => !p.outside).map(({ path, access }) => ({ path, access })),
    hosts: targets.urls.flatMap((url) => urlHost(url)?.host ?? []),
  });
  return {
    async before(call) {
      const described = describe(call);
      const targets = workspace.targets(call.args, described);
      const runtime = { name: 'workspace', decision: workspace.check(call.tool, targets, described) };
      const d = await policy.evaluate('before_tool_call', { args: call.args }, subject(call, targets), runtime);
      return d.verdict === 'allow' ? { allowed: true } : { allowed: false, reason: d.reason ?? 'denied' };
    },
    async after(call, result, isError) {
      const d = await policy.evaluate('after_tool_call', { args: call.args, result, isError }, subject(call, workspace.targets(call.args, describe(call))));
      return d.verdict === 'allow' ? { allowed: true } : { allowed: false, reason: d.reason ?? 'denied' };
    },
  };
}

function needsOf(options: AgentOptions): Needs {
  return {
    secrets: options.secrets ?? envSecrets,
    environment: options.environment ?? ((name) => process.env[name]),
    toolSecrets: options.toolSecrets,
    stoodIn: new Set(Object.keys(options.doubles ?? {}).map((name) => `tools.${name}`)),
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

const ajv = new Ajv2020({ allErrors: true, strict: false, useDefaults: true, validateFormats: false });

/**
 * Validate supplied params against the agent's `params` schemas, applying defaults.
 * A param without a `default` is required; params the agent does not declare are rejected.
 */
export function validateParams(agent: ResolvedAgent, supplied: Record<string, unknown>): Record<string, unknown> {
  const declared = agent.params;
  const problems: string[] = [];
  const params: Record<string, unknown> = {};
  for (const key of Object.keys(supplied)) if (!Object.hasOwn(declared, key)) problems.push(`unknown param "${key}"`);
  for (const [key, schema] of Object.entries(declared)) {
    if (Object.hasOwn(supplied, key)) params[key] = supplied[key];
    else if (Object.hasOwn(schema, 'default')) params[key] = structuredClone(schema.default);
    else {
      problems.push(`param "${key}" is required`);
      continue;
    }
    const validate = ajv.compile(schema);
    if (!validate(params[key])) {
      for (const e of validate.errors ?? []) problems.push(`param "${key}"${e.instancePath}: ${e.message ?? 'is invalid'}`);
    }
  }
  if (problems.length > 0) throw new ParamsError(problems);
  return params;
}
