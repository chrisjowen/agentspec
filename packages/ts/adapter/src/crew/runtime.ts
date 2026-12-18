import { randomUUID } from 'node:crypto';
import type { CrewCapability, Lock, RegistryResolver } from 'crewcompose';
import type { HarnessAdapter, ToolImplementation } from '../adapter.ts';
import { overrideWorkspaceIssues, overrideWorkspaceNotices } from '../capabilities.ts';
import { BindingError, CrewLimitError, SessionDeniedError, UnsupportedFeatureError, type UnsupportedIssue } from '../errors.ts';
import type { ExtensionApplier } from '../extensions.ts';
import { HandlerRegistry } from '../handlers.ts';
import { agentBlocks, bindInstrumentation, composeObservers, resolveInstrumentation, type Instrumentation } from '../instrumentation.ts';
import type { HumanChannel } from '../human.ts';
import { Policy, type Approver, type HookFailure, type PolicyObserver } from '../policy.ts';
import { connectRemote, type RemoteConnection, type RemoteOptions } from '../remote.ts';
import { assertCrewPreflight, type EnvironmentResolver } from '../preflight.ts';
import { Agent, envSecrets, fillRemoteSecrets, type SecretResolver } from '../runtime.ts';
import type { SessionStore } from '../sessions/types.ts';
import type { UiEvent } from '../ui.ts';
import { crewViews } from './compose.ts';
import { CrewContext } from './context.ts';
import { loadCrew } from './load.ts';
import { patternPackage, PatternRegistry, standardPatterns } from './registry.ts';
import type { PatternStrategy } from './strategy.ts';
import type { CrewCapabilities, Envelope, MemberSpec, ResolvedCrew } from './types.ts';

export interface CrewOptions {
  /** The harness local members run on. */
  adapter: HarnessAdapter;
  /** A different harness for some members, by member name. */
  adapters?: Record<string, HarnessAdapter> | undefined;
  /** Hook and guard handlers, for the crew and for every local member. */
  handlers?: HandlerRegistry | undefined;
  /** Function tool implementations shared by every local member, by tool name. */
  tools?: Record<string, ToolImplementation> | undefined;
  /** Function tool implementations for one member, by member name then tool name; merged over `tools`. */
  memberTools?: Record<string, Record<string, ToolImplementation>> | undefined;
  /** Stand-ins for local members' tools by name (eval doubles); see AgentOptions.doubles. */
  doubles?: Record<string, ToolImplementation> | undefined;
  /** Decides guard `ask` verdicts, for the crew and its members. */
  approve?: Approver | undefined;
  /** Fills `${secret:NAME}` placeholders. Defaults to environment variables. */
  secrets?: SecretResolver | undefined;
  /** Supplies declared environment values (`${env:NAME}`). Defaults to environment variables, then the declared default. */
  environment?: EnvironmentResolver | undefined;
  /** The root local members' workspaces are relative to. Default the process's working directory. */
  workspaceRoot?: string | undefined;
  extensions?: Record<string, ExtensionApplier> | undefined;
  ignoreExtensions?: string[] | undefined;
  onHookError?: ((failure: HookFailure) => void) | undefined;
  /** Sees every event the crew evaluates (messages, rounds, votes) and every event of its local members' sessions. */
  observe?: PolicyObserver | undefined;
  /** Telemetry and run tracking for the crew and its local members (see AgentOptions.instrumentation). */
  instrumentation?: Instrumentation[] | false | undefined;
  /** The pattern strategies the host provides. Default: {@link standardPatterns}, which finds installed pattern packages. */
  patterns?: PatternRegistry | undefined;
  /** Reaches a person, for patterns that ask one (human@1). */
  human?: HumanChannel | undefined;
  /** How remote members and remote tools are reached. */
  remote?: RemoteOptions | undefined;
  /** For loading by path: the registry for the pattern and `agent://` members. */
  registry?: RegistryResolver | undefined;
  /** For loading by path: the lock (default: `crew.lock` next to the crew file). */
  lock?: Lock | false | undefined;
  /** Where local members' sessions are kept. A crew with `session.durable: true` needs a durable store. Default: each member's own memory store. */
  sessions?: SessionStore | undefined;
}

/** What a run streams to `onEvent`: each delivered message, and text as streaming members produce it. */
/** What a crew run streams: each message, members' text as it comes, and their typed output and ui@1 trees. */
export type CrewEvent =
  | { type: 'message'; message: Envelope }
  | { type: 'delta'; member: string; text: string }
  | { type: 'output'; member: string; output: unknown }
  | (UiEvent & { member: string });

export interface CrewRunOptions {
  onEvent?: ((event: CrewEvent) => void) | undefined;
}

export interface CrewResult {
  /** `no-decision` when a vote decided nothing (or was stopped); `ok` otherwise. */
  status: 'ok' | 'no-decision';
  /** The crew's answer: the lead's, the winning option, the judge's or the report. */
  text: string;
  decision?: string;
  votes?: Record<string, string | null>;
  /** Results the pattern kept under distinct keys (parallel's branches, review's draft and critique). */
  outputs?: Record<string, string>;
  transcript: Envelope[];
  /** Spend reported by members that report cost. */
  costUsd: number;
}

/** A member as patterns see it. */
export interface CrewMember {
  name: string;
  role?: string;
  description: string;
  kind: 'local' | 'remote';
  capabilities: CrewCapabilities;
  /** The harness id for a local member, `remote:<protocol>` for a remote one. */
  runsOn: string;
  spec: MemberSpec;
}

/**
 * Load (if given a path), validate and bind a crew. Fails before anything runs if the file
 * is invalid, a member cannot be bound to its harness, a remote member cannot be reached,
 * no runner is registered for the pattern, or a member lacks a capability the pattern needs.
 */
export async function createCrew(source: string | ResolvedCrew, options: CrewOptions): Promise<Crew> {
  const handlers = options.handlers ?? new HandlerRegistry();
  const crew = typeof source === 'string' ? await loadCrew(source, { registry: options.registry, handlers: handlers.catalog(), lock: options.lock }) : source;
  if (crew.session?.durable && !options.sessions?.durable) throw new BindingError(`crew "${crew.name}" asks for durable member sessions (session.durable: true), and no durable session store is given`);
  const patterns = options.patterns ?? standardPatterns();
  // The strategy for the crew's pattern and for every pattern nested in its block.
  const strategies = new Map<string, PatternStrategy>();
  const views = crewViews(crew);
  for (const { view } of views) {
    const key = `${view.pattern.id}@${Number(view.pattern.version.split('.')[0])}`;
    if (strategies.has(key)) continue;
    const strategy = await patterns.resolve(view.pattern.id, Number(view.pattern.version.split('.')[0]));
    if (!strategy) throw new BindingError(`no runner is registered for pattern ${key} (${view.pattern.ref}); install ${patternPackage(view.pattern.id)} or register one in patterns`);
    strategies.set(key, strategy);
  }

  const memberBlocks = crew.members.flatMap((m) => (m.kind === 'local' ? agentBlocks(m.agent) : []));
  const instrumentation = await resolveInstrumentation(options.instrumentation, memberBlocks);
  const agents = new Map<string, Agent>();
  const adapters = new Map<string, HarnessAdapter>();
  const connections = new Map<string, RemoteConnection>();
  const members: CrewMember[] = [];
  // Pre-flight: the crew's own secrets and every local member's, all missing ones at once, before anything connects.
  const local = crew.members.flatMap((m) => (m.kind === 'local' ? [{ name: m.name, agent: m.agent }] : []));
  assertCrewPreflight(crew, local, { secrets: options.secrets ?? envSecrets, environment: options.environment ?? ((name) => process.env[name]) });
  // Capabilities: a member's own workspace (checked by Agent.bind), its crew override's (checked here, since Agent.bind does not see it), the pattern's, the budget's, then whatever the runner asks for given the block.
  const issues: UnsupportedIssue[] = [];
  const notices: UnsupportedIssue[] = [];
  try {
    for (const spec of crew.members) {
      if (spec.kind === 'local') {
        const adapter = options.adapters?.[spec.name] ?? options.adapter;
        const agent = await Agent.bind(spec.agent, {
          adapter,
          handlers,
          tools: { ...options.tools, ...options.memberTools?.[spec.name] },
          doubles: options.doubles,
          approve: options.approve,
          secrets: options.secrets,
          environment: options.environment,
          workspaceRoot: options.workspaceRoot,
          extensions: options.extensions,
          ignoreExtensions: options.ignoreExtensions,
          onHookError: options.onHookError,
          observe: options.observe,
          instrumentation,
          remote: options.remote,
          sessions: options.sessions,
          // A member whose own file sets no session retention takes the crew's.
          sessionRetention: crew.session?.retention,
        });
        notices.push(...agent.notices.map((notice) => ({ ...notice, pointer: `/members/${spec.name}${notice.pointer}` })));
        if (spec.overrides.workspace) {
          issues.push(
            ...overrideWorkspaceIssues(spec.agent.mcp, spec.overrides.workspace, adapter.capabilities).map((issue) => ({
              ...issue,
              pointer: `/members/${spec.name}/overrides/workspace`,
            })),
          );
          notices.push(
            ...overrideWorkspaceNotices(spec.agent.mcp, spec.overrides.workspace, adapter.capabilities).map((notice) => ({
              ...notice,
              pointer: `/members/${spec.name}/overrides/workspace`,
            })),
          );
        }
        agents.set(spec.name, agent);
        adapters.set(spec.name, adapter);
        members.push({ name: spec.name, ...(spec.role ? { role: spec.role } : {}), description: spec.description, kind: 'local', capabilities: adapter.crew, runsOn: adapter.id, spec });
      } else {
        const remote = fillRemoteSecrets(structuredClone(spec.remote), options.secrets ?? envSecrets, `remote member "${spec.name}"`, { environment: options.environment ?? ((name) => process.env[name]) }, crew.environment);
        const connection = await connectRemote(remote, options.remote);
        connections.set(spec.name, connection);
        const description = spec.description !== spec.name ? spec.description : (connection.description ?? spec.name);
        members.push({ name: spec.name, ...(spec.role ? { role: spec.role } : {}), description, kind: 'remote', capabilities: connection.capabilities, runsOn: `remote:${remote.protocol}`, spec });
      }
    }

    const need = (capability: CrewCapability, names: string[], pointer: string, why: string) => {
      for (const member of members.filter((m) => names.includes(m.name))) {
        if (!member.capabilities[capability]) {
          issues.push({ part: `crew.${capability}`, pointer, message: `member "${member.name}" (${member.runsOn}) lacks ${capability}, which ${why}` });
        }
      }
    };
    const everyone = members.map((m) => m.name);
    if (crew.limits.budgetUsd !== undefined) need('cost_reporting', everyone, '/limits/budget_usd', 'a budget needs to count spend');
    for (const { view, pointer } of views) {
      for (const capability of view.pattern.requires) need(capability, everyone, `${pointer}/pattern`, `${view.pattern.ref} requires of every member`);
      const strategy = strategies.get(`${view.pattern.id}@${Number(view.pattern.version.split('.')[0])}`)!;
      const checked = strategy.check?.(view, members, { adapters, handlers, human: options.human }) ?? { requires: [], issues: [] };
      for (const r of checked.requires) need(r.capability, r.members, pointer + r.pointer, r.why);
      issues.push(...checked.issues.map((issue) => ({ ...issue, pointer: pointer + issue.pointer })));
    }
    if (issues.length > 0) throw new UnsupportedFeatureError(`crew "${crew.name}"`, issues, `on ${[...new Set(members.map((m) => m.runsOn))].join(' and ')}`);
  } catch (error) {
    await Promise.allSettled([...connections.values()].map((c) => c.close()));
    throw error;
  }
  const observe = composeObservers(
    options.observe,
    bindInstrumentation(instrumentation, { kind: 'crew', name: crew.name, blocks: Object.assign({}, ...memberBlocks), ...(crew.lock ? { lock: crew.lock } : {}), secrets: options.secrets ?? envSecrets }),
  );
  return new Crew(crew, strategies, members, agents, adapters, connections, handlers, { ...options, observe }, notices);
}

/** A crew bound to its members' harnesses and remote agents. Run it with `run`. */
export class Crew {
  readonly definition: ResolvedCrew;
  readonly members: readonly CrewMember[];
  /** What the operator should know: every local member's own `best_effort` workspace gaps, and its crew override's (agent/v1 §6.6). */
  readonly notices: readonly UnsupportedIssue[];
  readonly #strategies: ReadonlyMap<string, PatternStrategy>;
  readonly #agents: Map<string, Agent>;
  readonly #adapters: Map<string, HarnessAdapter>;
  readonly #connections: Map<string, RemoteConnection>;
  readonly #handlers: HandlerRegistry;
  readonly #options: CrewOptions;

  constructor(
    definition: ResolvedCrew,
    strategies: ReadonlyMap<string, PatternStrategy>,
    members: CrewMember[],
    agents: Map<string, Agent>,
    adapters: Map<string, HarnessAdapter>,
    connections: Map<string, RemoteConnection>,
    handlers: HandlerRegistry,
    options: CrewOptions,
    notices: readonly UnsupportedIssue[] = [],
  ) {
    this.definition = definition;
    this.#strategies = strategies;
    this.members = members;
    this.notices = notices;
    this.#agents = agents;
    this.#adapters = adapters;
    this.#connections = connections;
    this.#handlers = handlers;
    this.#options = options;
  }

  /** The member's bound agent, for a local member. */
  agent(name: string): Agent | undefined {
    return this.#agents.get(name);
  }

  /** The member's harness adapter, for a local member. */
  adapter(name: string): HarnessAdapter | undefined {
    return this.#adapters.get(name);
  }

  /** Run the crew once on an input: `on_crew_start`, the pattern, the outcome, then `on_crew_end`. */
  async run(input: string, options: CrewRunOptions = {}): Promise<CrewResult> {
    const runId = randomUUID();
    const policy = new Policy(this.definition, { id: runId, agent: this.definition.name, params: {} }, {
      handlers: this.#handlers,
      approve: this.#options.approve,
      onHookError: this.#options.onHookError,
      observe: this.#options.observe,
    });
    const start = await policy.evaluate('on_crew_start', { input });
    if (start.verdict === 'deny') throw new SessionDeniedError('on_crew_start', start.reason);

    const controller = new AbortController();
    const context = new CrewContext(
      {
        owner: this,
        runId,
        policy,
        agents: this.#agents,
        connections: this.#connections,
        strategies: this.#strategies,
        handlers: this.#handlers,
        human: this.#options.human,
        signal: controller.signal,
        onEvent: options.onEvent,
        transcript: [],
        messages: 0,
        costUsd: 0,
        nestedRuns: 0,
      },
      this.definition,
      input,
    );
    const strategy = this.#strategies.get(`${this.definition.pattern.id}@${Number(this.definition.pattern.version.split('.')[0])}`)!;
    let result: CrewResult | undefined;
    try {
      const work = (async () => {
        const outcome = await strategy.run(context);
        return context.finish(outcome);
      })();
      const timeout = this.definition.limits.timeoutMs;
      if (timeout === undefined) result = await work;
      else {
        let timer: NodeJS.Timeout | undefined;
        const expired = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new CrewLimitError('timeout', `crew "${this.definition.name}" ran past its ${timeout} ms timeout`));
          }, timeout);
        });
        work.catch(() => {});
        try {
          result = await Promise.race([work, expired]);
        } finally {
          clearTimeout(timer);
        }
      }
      return result;
    } finally {
      await context.stopAll();
      await policy.evaluate('on_crew_end', result ? { status: result.status, text: result.text, ...(result.decision !== undefined ? { decision: result.decision } : {}) } : { status: 'failed' });
    }
  }

  /** Close the connections to remote members. */
  async close(): Promise<void> {
    await Promise.allSettled([...this.#connections.values()].map((c) => c.close()));
  }
}

export { CrewContext, type Outgoing } from './context.ts';
export { messageRefused } from './sessions.ts';
export { PatternRegistry };
