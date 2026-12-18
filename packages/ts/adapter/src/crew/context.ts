import { randomUUID } from 'node:crypto';
import type { BoundTool, HarnessAdapter, SubAgentPlan } from '../adapter.ts';
import type { HandlerRegistry } from '../handlers.ts';
import type { HumanChannel } from '../human.ts';
import type { Decision, Policy } from '../policy.ts';
import type { RemoteConnection } from '../remote.ts';
import type { Agent, CrewSessionOptions } from '../runtime.ts';
import { textTool } from '../tools.ts';
import { unitOf, viewOf } from './compose.ts';
import type { Crew, CrewEvent, CrewMember, CrewResult } from './runtime.ts';
import { LocalMemberSession, messageRefused, NativeDelegate, RemoteMemberSession, replyEvents } from './sessions.ts';
import type { PatternOutcome, PatternStrategy } from './strategy.ts';
import type { Attachment, Envelope, LocalMemberSpec, MemberReply, MemberSession, ResolvedCrew } from './types.ts';

/** A message a pattern sends: the coordinator fills in the id. */
export interface Outgoing {
  from: string;
  to: string;
  content: string;
  /** Files sent with the message; the recipient gets them as file parts after the text (crew/v1 §8). */
  attachments?: Attachment[];
  round?: number;
  visibility?: Envelope['visibility'];
  replyTo?: string;
}

/** What every context of one run shares, nested patterns' included: the transcript, the counters and the connections. */
export interface CrewRun {
  owner: Crew;
  runId: string;
  policy: Policy;
  agents: Map<string, Agent>;
  connections: Map<string, RemoteConnection>;
  /** The strategy for each pattern the crew runs, by `<id>@<major>`. */
  strategies: ReadonlyMap<string, PatternStrategy>;
  handlers: HandlerRegistry;
  human: HumanChannel | undefined;
  signal: AbortSignal;
  onEvent: ((event: CrewEvent) => void) | undefined;
  transcript: Envelope[];
  messages: number;
  costUsd: number;
  /** Nested pattern runs started so far, which name their contexts' sessions. */
  nestedRuns: number;
}

const asSubject = (message: { from: string; to: string }) => ({ from: message.from, to: message.to });

/**
 * What a pattern strategy works with during one run. Every message goes through `send`,
 * which runs the crew's guards and hooks, records the transcript, enforces the limits
 * and starts member sessions as they are first needed. A nested pattern runs in a child
 * context: the same run, its own block and input, and its own member sessions.
 */
export class CrewContext {
  readonly crew: ResolvedCrew;
  readonly runId: string;
  readonly input: string;
  readonly signal: AbortSignal;
  readonly #run: CrewRun;
  /** Added to session ids, so a member's sessions in nested runs are told apart. */
  readonly #scope: string;
  /** Sessions by member, as promises so parallel messages to one member open it once. */
  readonly #sessions = new Map<string, Promise<MemberSession>>();
  readonly #native = new Map<string, NativeDelegate>();

  constructor(run: CrewRun, crew: ResolvedCrew, input: string, scope = '') {
    this.#run = run;
    this.#scope = scope;
    this.crew = crew;
    this.runId = run.runId;
    this.input = input;
    this.signal = run.signal;
  }

  /** Every message of the run so far, nested patterns' included. */
  get transcript(): Envelope[] {
    return this.#run.transcript;
  }

  /** Spend reported by members so far. */
  get costUsd(): number {
    return this.#run.costUsd;
  }

  /** The pattern's block as written in the crew file. */
  get block(): Record<string, unknown> {
    const block = this.crew.block;
    return typeof block === 'object' && block !== null && !Array.isArray(block) ? (block as Record<string, unknown>) : {};
  }

  get members(): readonly CrewMember[] {
    return this.#run.owner.members;
  }

  /** The crew's handlers (for gate handlers a pattern names). */
  get handlers(): HandlerRegistry {
    return this.#run.handlers;
  }

  /** The host's channel to a person, when it has one. */
  get human(): HumanChannel | undefined {
    return this.#run.human;
  }

  /** The harness a local member runs on. */
  harness(name: string): HarnessAdapter | undefined {
    return this.#run.owner.adapter(name);
  }

  member(name: string): CrewMember {
    const member = this.#run.owner.members.find((m) => m.name === name);
    if (!member) throw new Error(`crew "${this.crew.name}" has no member "${name}"`);
    return member;
  }

  /** Fire a crew event (`on_round_end`, `before_vote` or one of the pattern's own) and return the guards' decision. */
  emit(event: string, data: Record<string, unknown> = {}, subject: { from?: string; to?: string } = {}): Promise<Decision> {
    return this.#run.policy.evaluate(event, data, subject);
  }

  /** The messages `member` may be shown now, by its `overrides.visibility`. */
  visibleTo(member: string): Envelope[] {
    const visibility = this.member(member).spec.overrides.visibility;
    if (visibility === 'none') return [];
    return this.transcript.filter((m) => m.from === member || m.to === member || (visibility === 'transcript' && m.visibility === 'crew'));
  }

  /**
   * Run a nested pattern (composition) on an input: its strategy, in a child context whose
   * sessions end when it does. `spec` is the nested pattern as written: `{ pattern, <block> }`.
   */
  async runNested(spec: Record<string, unknown>, input: string): Promise<PatternOutcome> {
    const view = viewOf(this.crew, spec);
    const strategy = this.#run.strategies.get(`${view.pattern.id}@${Number(view.pattern.version.split('.')[0])}`);
    if (!strategy) throw new Error(`no strategy for nested pattern ${view.pattern.ref}`);
    const child = new CrewContext(this.#run, view, input, `${this.#scope}:${++this.#run.nestedRuns}`);
    try {
      return await strategy.run(child);
    } finally {
      await child.stopAll();
    }
  }

  /**
   * Run one unit of a composite pattern on an input: its own fresh child context sends a
   * member the input (from the coordinator) and its answer is the outcome, or a nested pattern
   * runs with {@link runNested} — either way the unit starts with no standing memory of a
   * previous call, since a composite pattern that calls this more than once (loop@1, human@1)
   * rebuilds the context it needs into `input` itself.
   */
  async runUnit(value: unknown, input: string, options: Pick<Outgoing, 'round' | 'visibility'> = {}): Promise<PatternOutcome> {
    const unit = unitOf(value);
    if (!unit) throw new Error(`not a member or a nested pattern: ${JSON.stringify(value)}`);
    if ('nested' in unit) return this.runNested(unit.nested, input);
    const child = new CrewContext(this.#run, this.crew, input, `${this.#scope}:${++this.#run.nestedRuns}`);
    try {
      const reply = await child.send({ from: 'coordinator', to: unit.member, content: input, ...options });
      if (reply.status !== 'ok') return { status: 'no-decision', answer: messageRefused(unit.member, reply) };
      return { status: 'ok', answer: reply.text, ...(reply.output !== undefined ? { output: reply.output } : {}) };
    } finally {
      await child.stopAll();
    }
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
    if (member.spec.kind === 'remote') return new RemoteMemberSession(name, this.#run.connections.get(name)!);
    const spec = member.spec;
    const session = await this.#run.agents.get(name)!.startSession({
      params: spec.params,
      sessionId: `${this.runId}:${name}${this.#scope}`,
      parent: { id: this.runId },
      identity: { crew: this.runId },
      promptAppend: spec.overrides.promptAppend,
      limits: spec.overrides.limits,
      ...(spec.overrides.workspace ? { workspace: { boundaries: [spec.overrides.workspace], cwd: spec.overrides.workspace.cwd } } : {}),
      ...extra,
    });
    return new LocalMemberSession(name, session);
  }

  #limitReached(): string | undefined {
    const { maxMessages, budgetUsd } = this.crew.limits;
    if (maxMessages !== undefined && this.#run.messages >= maxMessages) return `the crew's message limit (${maxMessages}) is reached`;
    if (budgetUsd !== undefined && this.#run.costUsd >= budgetUsd) return `the crew's budget (${budgetUsd} USD) is spent`;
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
      attachments: message.attachments ?? [],
      ...(message.replyTo !== undefined ? { replyTo: message.replyTo } : {}),
    };
  }

  #record(envelope: Envelope): void {
    this.#run.transcript.push(envelope);
    this.#run.onEvent?.({ type: 'message', message: envelope });
  }

  /** Send a message through the coordinator and wait for the member's reply. */
  async send(message: Outgoing): Promise<MemberReply> {
    if (this.signal.aborted) return { status: 'denied', reason: "the crew's run has ended" };
    const limit = this.#limitReached();
    if (limit) return { status: 'denied', reason: limit };
    const envelope = this.#envelope(message);
    this.#run.messages++;
    const before = await this.#run.policy.evaluate('before_message', { message: envelope }, asSubject(envelope));
    if (before.verdict === 'deny') return { status: 'denied', reason: before.reason ?? 'denied' };
    this.#record(envelope);

    let opening = this.#sessions.get(message.to);
    if (!opening) {
      opening = this.#open(message.to);
      this.#sessions.set(message.to, opening);
    }
    const session = await opening;
    let reply: MemberReply | undefined;
    const onEvent = this.#run.onEvent;
    if (onEvent && this.member(message.to).capabilities.streaming) {
      for await (const event of session.stream(envelope, this.signal)) {
        if (event.type === 'reply') reply = event.reply;
        else if (event.type === 'delta') onEvent({ type: 'delta', member: message.to, text: event.text });
        else onEvent({ ...event, member: message.to });
      }
    } else {
      reply = await session.send(envelope, this.signal);
      // Without streaming the answer's typed output and ui tree still reach the host, before the reply.
      if (onEvent) for (const event of replyEvents(reply)) if (event.type === 'output' || event.type === 'ui') onEvent({ ...event, member: message.to });
    }
    if (!reply) throw new Error(`member "${message.to}" ended its stream without a reply`);
    return this.#replied(envelope, reply);
  }

  async #replied(envelope: Envelope, reply: MemberReply): Promise<MemberReply> {
    // What a reply cost (even a withheld one) counts against the crew's budget (§7.5).
    this.#run.costUsd += reply.costUsd ?? 0;
    if (reply.status !== 'ok') return reply;
    const answer = this.#envelope({
      from: envelope.to,
      to: envelope.from,
      content: reply.text,
      ...(reply.attachments ? { attachments: reply.attachments } : {}),
      visibility: envelope.visibility,
      replyTo: envelope.id,
      ...(envelope.round !== undefined ? { round: envelope.round } : {}),
    });
    // The coordinator records a member's model switches on its answer (crew/v1 §10).
    if (reply.switches) answer.switches = reply.switches;
    // A native delegate's own usage, when the harness can attribute it, is recorded the same way (§12).
    if (reply.reportedCostUsd !== undefined) answer.reportedCostUsd = reply.reportedCostUsd;
    const after = await this.#run.policy.evaluate('after_message', { message: envelope, reply: answer }, asSubject(answer));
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
    return textTool({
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
    });
  }

  /**
   * A local delegate for `from`'s harness to run as a native sub-agent. The returned plan's
   * delegation gate runs the same crew guards and delegate events as the coordinated path, and
   * stores the delegate's session and each delegation as a turn, as a coordinated member's are.
   *
   * The delegate always produces its declared output through the emulated `respond` tool, even
   * when its own adapter declares `output.json`/`output.ui` native: `DelegationGate.after` only
   * carries text back from the harness's native-sub-agent interception point, so there is no
   * channel for a native structured value to reach validation.
   */
  nativeSubagent(from: string, to: string, guard?: () => string | undefined): SubAgentPlan {
    const member = this.member(to);
    if (member.spec.kind !== 'local') throw new Error(`member "${to}" is remote and cannot be a native sub-agent`);
    const spec: LocalMemberSpec = member.spec;
    const agent = this.#run.agents.get(to)!;
    const native = agent.delegate(
      {
        params: spec.params,
        sessionId: `${this.runId}:${to}${this.#scope}`,
        parent: { id: this.runId },
        identity: { crew: this.runId },
        promptAppend: spec.overrides.promptAppend,
        limits: spec.overrides.limits,
        ...(spec.overrides.workspace ? { workspace: { boundaries: [spec.overrides.workspace], cwd: spec.overrides.workspace.cwd } } : {}),
      },
      agent.sessionOutput('emulated'),
    );
    const reportsUsage = this.#run.agents.get(from)!.adapter.crew.delegate_usage_reporting === true;
    const delegate = new NativeDelegate(to, native, reportsUsage);
    this.#native.set(to, delegate);
    let pending: Envelope | undefined;
    return {
      name: to,
      description: member.description,
      plan: native.plan,
      delegation: {
        before: async (task) => {
          if (this.signal.aborted) return { allowed: false, reason: messageRefused(to, { status: 'denied', reason: "the crew's run has ended" }) };
          const limit = guard?.() ?? this.#limitReached();
          if (limit) return { allowed: false, reason: messageRefused(to, { status: 'denied', reason: limit }) };
          const envelope = this.#envelope({ from, to, content: task, visibility: 'private' });
          this.#run.messages++;
          const decision = await this.#run.policy.evaluate('before_message', { message: envelope }, asSubject(envelope));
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
    if (outcome.outputs !== undefined) result.outputs = outcome.outputs;
    return result;
  }

  async #ask(member: string, content: string): Promise<string> {
    const reply = await this.send({ from: 'coordinator', to: member, content, visibility: 'private' });
    return reply.status === 'ok' ? reply.text : messageRefused(member, reply);
  }

  #transcriptText(): string {
    return ['Transcript:', ...this.transcript.map((m) => `- ${m.from} → ${m.to}: ${m.content}`)].join('\n');
  }

  /** Stop every session this context started, in member order. */
  async stopAll(): Promise<void> {
    for (const member of this.#run.owner.members) {
      const session = this.#sessions.get(member.name);
      if (session) await session.then((s) => s.stop()).catch(() => {});
      await this.#native.get(member.name)?.stop();
    }
  }
}
