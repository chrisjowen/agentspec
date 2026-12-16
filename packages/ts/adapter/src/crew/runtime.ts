import { randomUUID } from 'node:crypto';
import type { CrewCapability, Lock, RegistryResolver } from 'agentspec';
import type { BoundTool, HarnessAdapter, SubAgentPlan, ToolImplementation } from '../adapter.ts';
import { BindingError, CrewLimitError, SessionDeniedError, UnsupportedFeatureError, type UnsupportedIssue } from '../errors.ts';
import type { ExtensionApplier } from '../extensions.ts';
import { HandlerRegistry } from '../handlers.ts';
import { Policy, type Approver, type Decision, type HookFailure, type PolicyObserver } from '../policy.ts';
import { connectRemote, type RemoteConnection, type RemoteOptions } from '../remote.ts';
import { Agent, envSecrets, fillRemoteSecrets, type AgentSession, type CrewSessionOptions, type SecretResolver } from '../runtime.ts';
import { loadCrew } from './load.ts';
import { PatternRegistry, standardPatterns, type PatternOutcome, type PatternRunner } from './patterns.ts';
import type { CrewCapabilities, Envelope, LocalMemberSpec, MemberReply, MemberSession, MemberSpec, ResolvedCrew, SessionEvent } from './types.ts';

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
  /** Decides guard `ask` verdicts, for the crew and its members. */
  approve?: Approver | undefined;
  /** Fills `${secret:NAME}` placeholders. Defaults to environment variables. */
  secrets?: SecretResolver | undefined;
  extensions?: Record<string, ExtensionApplier> | undefined;
  ignoreExtensions?: string[] | undefined;
  onHookError?: ((failure: HookFailure) => void) | undefined;
  /** Sees every event the crew evaluates (messages, rounds, votes) and every event of its local members' sessions. */
  observe?: PolicyObserver | undefined;
  /** The pattern runners the host provides. Default: orchestrator@1 and committee@1. */
  patterns?: PatternRegistry | undefined;
  /** How remote members and remote tools are reached. */
  remote?: RemoteOptions | undefined;
  /** For loading by path: the registry for the pattern and `agent://` members. */
  registry?: RegistryResolver | undefined;
  /** For loading by path: the lock (default: `crew.lock` next to the crew file). */
  lock?: Lock | false | undefined;
}

/** What a run streams to `onEvent`: each delivered message, and text as streaming members produce it. */
export type CrewEvent = { type: 'message'; message: Envelope } | { type: 'delta'; member: string; text: string };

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

const asSubject = (message: { from: string; to: string }) => ({ from: message.from, to: message.to });

/** The text a sender is shown in place of a reply that did not come. */
export function messageRefused(member: string, reply: Exclude<MemberReply, { status: 'ok' }>): string {
  return `[${member}: ${reply.status === 'denied' ? 'message denied' : 'reply withheld'}: ${reply.reason}]`;
}

/**
 * Load (if given a path), validate and bind a crew. Fails before anything runs if the file
 * is invalid, a member cannot be bound to its harness, a remote member cannot be reached,
 * no runner is registered for the pattern, or a member lacks a capability the pattern needs.
 */
export async function createCrew(source: string | ResolvedCrew, options: CrewOptions): Promise<Crew> {
  const handlers = options.handlers ?? new HandlerRegistry();
  const crew = typeof source === 'string' ? await loadCrew(source, { registry: options.registry, handlers: handlers.catalog(), lock: options.lock }) : source;
  const patterns = options.patterns ?? standardPatterns();
  const major = Number(crew.pattern.version.split('.')[0]);
  const runner = patterns.get(crew.pattern.id, major);
  if (!runner) throw new BindingError(`no runner is registered for pattern ${crew.pattern.id}@${major} (${crew.pattern.ref}); register one in patterns`);

  const agents = new Map<string, Agent>();
  const adapters = new Map<string, HarnessAdapter>();
  const connections = new Map<string, RemoteConnection>();
  const members: CrewMember[] = [];
  try {
    for (const spec of crew.members) {
      if (spec.kind === 'local') {
        const adapter = options.adapters?.[spec.name] ?? options.adapter;
        const agent = await Agent.bind(spec.agent, {
          adapter,
          handlers,
          tools: { ...options.tools, ...options.memberTools?.[spec.name] },
          approve: options.approve,
          secrets: options.secrets,
          extensions: options.extensions,
          ignoreExtensions: options.ignoreExtensions,
          onHookError: options.onHookError,
          observe: options.observe,
          remote: options.remote,
        });
        agents.set(spec.name, agent);
        adapters.set(spec.name, adapter);
        members.push({ name: spec.name, ...(spec.role ? { role: spec.role } : {}), description: spec.description, kind: 'local', capabilities: adapter.crew, runsOn: adapter.id, spec });
      } else {
        const remote = fillRemoteSecrets(structuredClone(spec.remote), options.secrets ?? envSecrets, `remote member "${spec.name}"`);
        const connection = await connectRemote(remote, options.remote);
        connections.set(spec.name, connection);
        const description = spec.description !== spec.name ? spec.description : (connection.description ?? spec.name);
        members.push({ name: spec.name, ...(spec.role ? { role: spec.role } : {}), description, kind: 'remote', capabilities: connection.capabilities, runsOn: `remote:${remote.protocol}`, spec });
      }
    }

    // Capabilities: the pattern's, the budget's, then whatever the runner asks for given the block.
    const issues: UnsupportedIssue[] = [];
    const need = (capability: CrewCapability, names: string[], pointer: string, why: string) => {
      for (const member of members.filter((m) => names.includes(m.name))) {
        if (!member.capabilities[capability]) {
          issues.push({ part: `crew.${capability}`, pointer, message: `member "${member.name}" (${member.runsOn}) lacks ${capability}, which ${why}` });
        }
      }
    };
    const everyone = members.map((m) => m.name);
    for (const capability of crew.pattern.requires) need(capability, everyone, '/pattern', `${crew.pattern.ref} requires of every member`);
    if (crew.limits.budgetUsd !== undefined) need('cost_reporting', everyone, '/limits/budget_usd', 'a budget needs to count spend');
    const checked = runner.check?.(crew, members, { adapters }) ?? { requires: [], issues: [] };
    for (const r of checked.requires) need(r.capability, r.members, r.pointer, r.why);
    issues.push(...checked.issues);
    if (issues.length > 0) throw new UnsupportedFeatureError(`crew "${crew.name}"`, issues, `on ${[...new Set(members.map((m) => m.runsOn))].join(' and ')}`);
  } catch (error) {
    await Promise.allSettled([...connections.values()].map((c) => c.close()));
    throw error;
  }
  return new Crew(crew, runner, members, agents, adapters, connections, handlers, options);
}

/** A crew bound to its members' harnesses and remote agents. Run it with `run`. */
export class Crew {
  readonly definition: ResolvedCrew;
  readonly members: readonly CrewMember[];
  readonly #runner: PatternRunner;
  readonly #agents: Map<string, Agent>;
  readonly #adapters: Map<string, HarnessAdapter>;
  readonly #connections: Map<string, RemoteConnection>;
  readonly #handlers: HandlerRegistry;
  readonly #options: CrewOptions;

  constructor(
    definition: ResolvedCrew,
    runner: PatternRunner,
    members: CrewMember[],
    agents: Map<string, Agent>,
    adapters: Map<string, HarnessAdapter>,
    connections: Map<string, RemoteConnection>,
    handlers: HandlerRegistry,
    options: CrewOptions,
  ) {
    this.definition = definition;
    this.#runner = runner;
    this.members = members;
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
    const context = new CrewContext(this, runId, input, policy, this.#agents, this.#connections, controller.signal, options);
    let result: CrewResult | undefined;
    try {
      const work = (async () => {
        const outcome = await this.#runner.run(context);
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

/** A message a pattern sends: the coordinator fills in the id and attachments. */
export interface Outgoing {
  from: string;
  to: string;
  content: string;
  round?: number;
  visibility?: Envelope['visibility'];
  replyTo?: string;
}

/**
 * What a pattern runner works with during one run. Every message goes through `send`,
 * which runs the crew's guards and hooks, records the transcript, enforces the limits
 * and starts member sessions as they are first needed.
 */
export class CrewContext {
  readonly crew: ResolvedCrew;
  readonly runId: string;
  readonly input: string;
  readonly signal: AbortSignal;
  readonly transcript: Envelope[] = [];
  readonly #owner: Crew;
  readonly #policy: Policy;
  readonly #agents: Map<string, Agent>;
  readonly #connections: Map<string, RemoteConnection>;
  /** Sessions by member, as promises so parallel messages to one member open it once. */
  readonly #sessions = new Map<string, Promise<MemberSession>>();
  readonly #native = new Map<string, NativeDelegate>();
  readonly #onEvent: ((event: CrewEvent) => void) | undefined;
  #messages = 0;
  costUsd = 0;

  constructor(
    owner: Crew,
    runId: string,
    input: string,
    policy: Policy,
    agents: Map<string, Agent>,
    connections: Map<string, RemoteConnection>,
    signal: AbortSignal,
    options: CrewRunOptions,
  ) {
    this.#owner = owner;
    this.crew = owner.definition;
    this.runId = runId;
    this.input = input;
    this.#policy = policy;
    this.#agents = agents;
    this.#connections = connections;
    this.signal = signal;
    this.#onEvent = options.onEvent;
  }

  /** The pattern's block as written in the crew file. */
  get block(): Record<string, unknown> {
    const block = this.crew.block;
    return typeof block === 'object' && block !== null && !Array.isArray(block) ? (block as Record<string, unknown>) : {};
  }

  get members(): readonly CrewMember[] {
    return this.#owner.members;
  }

  /** The harness a local member runs on. */
  harness(name: string): HarnessAdapter | undefined {
    return this.#owner.adapter(name);
  }

  member(name: string): CrewMember {
    const member = this.#owner.members.find((m) => m.name === name);
    if (!member) throw new Error(`crew "${this.crew.name}" has no member "${name}"`);
    return member;
  }

  /** Fire a crew event (`on_round_end`, `before_vote` or one of the pattern's own) and return the guards' decision. */
  emit(event: string, data: Record<string, unknown> = {}, subject: { from?: string; to?: string } = {}): Promise<Decision> {
    return this.#policy.evaluate(event, data, subject);
  }

  /** The messages `member` may be shown now, by its `overrides.visibility`. */
  visibleTo(member: string): Envelope[] {
    const visibility = this.member(member).spec.overrides.visibility;
    if (visibility === 'none') return [];
    return this.transcript.filter((m) => m.from === member || m.to === member || (visibility === 'transcript' && m.visibility === 'crew'));
  }

  /**
   * Start a local member's session with crew additions (a lead's delegate tools or native
   * sub-agents). Members a pattern does not start this way start on their first message.
   */
  async start(name: string, options: Pick<CrewSessionOptions, 'tools' | 'subagents'> = {}): Promise<void> {
    if (this.#sessions.has(name)) throw new Error(`member "${name}" already has a session`);
    const session = this.#open(name, options);
    this.#sessions.set(name, session);
    await session;
  }

  async #open(name: string, extra: Pick<CrewSessionOptions, 'tools' | 'subagents'> = {}): Promise<MemberSession> {
    const member = this.member(name);
    if (member.spec.kind === 'remote') return new RemoteMemberSession(name, this.#connections.get(name)!);
    const spec = member.spec;
    const session = await this.#agents.get(name)!.startSession({
      params: spec.params,
      sessionId: `${this.runId}:${name}`,
      promptAppend: spec.overrides.promptAppend,
      ...extra,
    });
    return new LocalMemberSession(name, session);
  }

  #limitReached(): string | undefined {
    const { maxMessages, budgetUsd } = this.crew.limits;
    if (maxMessages !== undefined && this.#messages >= maxMessages) return `the crew's message limit (${maxMessages}) is reached`;
    if (budgetUsd !== undefined && this.costUsd >= budgetUsd) return `the crew's budget (${budgetUsd} USD) is spent`;
    return undefined;
  }

  #envelope(message: Outgoing): Envelope {
    return {
      id: randomUUID(),
      from: message.from,
      to: message.to,
      visibility: message.visibility ?? 'crew',
      ...(message.round !== undefined ? { round: message.round } : {}),
      content: message.content,
      attachments: [],
      ...(message.replyTo !== undefined ? { replyTo: message.replyTo } : {}),
    };
  }

  #record(envelope: Envelope): void {
    this.transcript.push(envelope);
    this.#onEvent?.({ type: 'message', message: envelope });
  }

  /** Send a message through the coordinator and wait for the member's reply. */
  async send(message: Outgoing): Promise<MemberReply> {
    if (this.signal.aborted) return { status: 'denied', reason: "the crew's run has ended" };
    const limit = this.#limitReached();
    if (limit) return { status: 'denied', reason: limit };
    const envelope = this.#envelope(message);
    this.#messages++;
    const before = await this.#policy.evaluate('before_message', { message: envelope }, asSubject(envelope));
    if (before.verdict === 'deny') return { status: 'denied', reason: before.reason ?? 'denied' };
    this.#record(envelope);

    let opening = this.#sessions.get(message.to);
    if (!opening) {
      opening = this.#open(message.to);
      this.#sessions.set(message.to, opening);
    }
    const session = await opening;
    let reply: MemberReply | undefined;
    if (this.#onEvent && this.member(message.to).capabilities.streaming) {
      for await (const event of session.stream(envelope, this.signal)) {
        if (event.type === 'delta') this.#onEvent({ type: 'delta', member: message.to, text: event.text });
        else reply = event.reply;
      }
    } else {
      reply = await session.send(envelope, this.signal);
    }
    if (!reply) throw new Error(`member "${message.to}" ended its stream without a reply`);
    return this.#replied(envelope, reply);
  }

  async #replied(envelope: Envelope, reply: MemberReply): Promise<MemberReply> {
    if (reply.status !== 'ok') return reply;
    this.costUsd += reply.costUsd ?? 0;
    const answer = this.#envelope({ from: envelope.to, to: envelope.from, content: reply.text, visibility: envelope.visibility, replyTo: envelope.id, ...(envelope.round !== undefined ? { round: envelope.round } : {}) });
    const after = await this.#policy.evaluate('after_message', { message: envelope, reply: answer }, asSubject(answer));
    if (after.verdict === 'deny') return { status: 'withheld', reason: after.reason ?? 'withheld' };
    this.#record(answer);
    return reply;
  }

  /**
   * A tool for `from` (a lead) that delegates to `to` through the coordinator: the
   * coordinated path, for any harness and for remote members.
   */
  delegateTool(from: string, to: string, guard?: () => string | undefined): BoundTool {
    const member = this.member(to);
    return {
      name: to,
      description: member.description,
      kind: 'agent',
      parameters: { type: 'object', properties: { prompt: { type: 'string', description: `The task for ${to}.` } }, required: ['prompt'] },
      invoke: async (args) => {
        const refused = guard?.();
        if (refused) return messageRefused(to, { status: 'denied', reason: refused });
        const reply = await this.send({ from, to, content: String(args.prompt ?? ''), visibility: 'private' });
        return reply.status === 'ok' ? reply.text : messageRefused(to, reply);
      },
    };
  }

  /**
   * A local delegate for `from`'s harness to run as a native sub-agent. The returned plan's
   * delegation gate runs the same crew guards and delegate events as the coordinated path.
   */
  nativeSubagent(from: string, to: string, guard?: () => string | undefined): SubAgentPlan {
    const member = this.member(to);
    if (member.spec.kind !== 'local') throw new Error(`member "${to}" is remote and cannot be a native sub-agent`);
    const spec: LocalMemberSpec = member.spec;
    const plan = this.#agents.get(to)!.plan({ params: spec.params, sessionId: `${this.runId}:${to}`, promptAppend: spec.overrides.promptAppend });
    const delegate = new NativeDelegate(to, plan.policy, plan.params);
    this.#native.set(to, delegate);
    let pending: Envelope | undefined;
    return {
      name: to,
      description: member.description,
      plan,
      delegation: {
        before: async (task) => {
          if (this.signal.aborted) return { allowed: false, reason: messageRefused(to, { status: 'denied', reason: "the crew's run has ended" }) };
          const limit = guard?.() ?? this.#limitReached();
          if (limit) return { allowed: false, reason: messageRefused(to, { status: 'denied', reason: limit }) };
          const envelope = this.#envelope({ from, to, content: task, visibility: 'private' });
          this.#messages++;
          const decision = await this.#policy.evaluate('before_message', { message: envelope }, asSubject(envelope));
          if (decision.verdict === 'deny') return { allowed: false, reason: messageRefused(to, { status: 'denied', reason: decision.reason ?? 'denied' }) };
          this.#record(envelope);
          const refused = await delegate.before(task);
          if (refused) return { allowed: false, reason: messageRefused(to, refused) };
          pending = envelope;
          return { allowed: true };
        },
        after: async (task, result) => {
          const envelope = pending ?? this.#envelope({ from, to, content: task, visibility: 'private' });
          pending = undefined;
          const reply = await this.#replied(envelope, await delegate.after(task, result));
          return reply.status === 'ok' ? { allowed: true, text: reply.text } : { allowed: false, reason: reply.reason, text: messageRefused(to, reply) };
        },
      },
    };
  }

  /** Turn the pattern's outcome into the crew's result, asking a judge or a reporter when the crew says so. */
  async finish(outcome: PatternOutcome): Promise<CrewResult> {
    const { by, judge, reportBy } = this.crew.outcome;
    let text: string;
    if (by === 'judge') text = await this.#ask(judge!, `${this.input}\n\nJudge the discussion below and give the crew's answer to the question above.\n\n${this.#transcriptText()}`);
    else if (by === 'last') text = [...this.transcript].reverse().find((m) => m.replyTo !== undefined)?.content ?? outcome.answer ?? '';
    else if (by === 'vote') text = outcome.decision ?? 'No decision.';
    else text = outcome.answer ?? '';
    if (reportBy !== undefined) {
      const decided = outcome.decision !== undefined ? `\n\nThe decision: ${outcome.decision}.` : outcome.status === 'no-decision' ? '\n\nThe crew reached no decision.' : '';
      text = await this.#ask(reportBy, `${this.input}\n\nWrite the crew's final answer for the user.${decided}\n\nThe answer so far:\n${text}\n\n${this.#transcriptText()}`);
    }
    const result: CrewResult = { status: outcome.status, text, transcript: [...this.transcript], costUsd: this.costUsd };
    if (outcome.decision !== undefined) result.decision = outcome.decision;
    if (outcome.votes !== undefined) result.votes = outcome.votes;
    return result;
  }

  async #ask(member: string, content: string): Promise<string> {
    const reply = await this.send({ from: 'coordinator', to: member, content, visibility: 'private' });
    return reply.status === 'ok' ? reply.text : messageRefused(member, reply);
  }

  #transcriptText(): string {
    return ['Transcript:', ...this.transcript.map((m) => `- ${m.from} → ${m.to}: ${m.content}`)].join('\n');
  }

  /** Stop every session the run started, in member order. */
  async stopAll(): Promise<void> {
    for (const member of this.#owner.members) {
      const session = this.#sessions.get(member.name);
      if (session) await session.then((s) => s.stop()).catch(() => {});
      await this.#native.get(member.name)?.stop();
    }
  }
}

/** A local member: an agent session on its harness. */
class LocalMemberSession implements MemberSession {
  readonly member: string;
  readonly #session: AgentSession;

  constructor(member: string, session: AgentSession) {
    this.member = member;
    this.#session = session;
  }

  async send(message: Envelope): Promise<MemberReply> {
    if (this.#session.ended) return { status: 'denied', reason: `${this.member}'s session has ended` };
    const result = await this.#session.turn(message.content);
    if (result.status === 'ok') return { status: 'ok', text: result.text, ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}) };
    return { status: result.status, reason: result.reason };
  }

  async *stream(message: Envelope): AsyncIterable<SessionEvent> {
    yield { type: 'reply', reply: await this.send(message) };
  }

  stop(): Promise<void> {
    return this.#session.close();
  }
}

/** A remote member: one conversation (context) with the remote agent per run. */
class RemoteMemberSession implements MemberSession {
  readonly member: string;
  readonly #connection: RemoteConnection;
  #contextId: string | undefined;

  constructor(member: string, connection: RemoteConnection) {
    this.member = member;
    this.#connection = connection;
  }

  async send(message: Envelope, signal?: AbortSignal): Promise<MemberReply> {
    const reply = await this.#connection.send(message.content, { contextId: this.#contextId, signal });
    if (reply.contextId) this.#contextId = reply.contextId;
    return { status: 'ok', text: reply.text };
  }

  async *stream(message: Envelope, signal?: AbortSignal): AsyncIterable<SessionEvent> {
    for await (const event of this.#connection.stream(message.content, { contextId: this.#contextId, signal })) {
      if (event.type === 'delta') yield event;
      else {
        if (event.reply.contextId) this.#contextId = event.reply.contextId;
        yield { type: 'reply', reply: { status: 'ok', text: event.reply.text } };
      }
    }
  }

  async stop(): Promise<void> {}
}

/**
 * A delegate the lead's harness runs as a native sub-agent. The harness runs the model;
 * this runs the delegate's own session and turn events around each delegation, as an
 * agent session would.
 */
class NativeDelegate {
  readonly #name: string;
  readonly #policy: Policy;
  readonly #params: Record<string, unknown>;
  #state: 'new' | 'open' | 'refused' | 'ended' = 'new';

  constructor(name: string, policy: Policy, params: Record<string, unknown>) {
    this.#name = name;
    this.#policy = policy;
    this.#params = params;
  }

  async before(task: string): Promise<Exclude<MemberReply, { status: 'ok' }> | undefined> {
    if (this.#state === 'new') {
      const start = await this.#policy.evaluate('on_session_start', { params: this.#params });
      this.#state = start.verdict === 'deny' ? 'refused' : 'open';
      if (this.#state === 'refused') return { status: 'denied', reason: `on_session_start was denied${start.reason ? `: ${start.reason}` : ''}` };
    }
    if (this.#state !== 'open') return { status: 'denied', reason: `${this.#name}'s session has ended` };
    const before = await this.#policy.evaluate('before_turn', { input: task });
    return before.verdict === 'deny' ? { status: 'denied', reason: before.reason ?? 'denied' } : undefined;
  }

  async after(task: string, text: string): Promise<MemberReply> {
    const response = await this.#policy.evaluate('before_response', { input: task, response: text });
    const after = await this.#policy.evaluate('after_turn', { input: task, response: response.verdict === 'allow' ? text : undefined });
    if (after.verdict === 'deny') this.#state = 'ended';
    if (response.verdict === 'deny') return { status: 'withheld', reason: response.reason ?? 'withheld' };
    return { status: 'ok', text };
  }

  async stop(): Promise<void> {
    if (this.#state === 'new' || this.#state === 'refused') return;
    const ended = this.#state === 'ended';
    this.#state = 'ended';
    await this.#policy.evaluate('on_session_end', { reason: ended ? 'denied' : 'closed' });
  }
}

export { PatternRegistry };
