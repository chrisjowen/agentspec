import { MediaError } from '../errors.ts';
import { LimitExceededError, type SessionMeter } from '../limits.ts';
import { answer, outputErrors, type SessionOutput } from '../output.ts';
import type { Policy } from '../policy.ts';
import type { RemoteConnection } from '../remote.ts';
import type { AgentSession } from '../runtime.ts';
import type { NativeSession, TurnResult, TurnStore } from '../session.ts';
import type { UiEvent } from '../ui.ts';
import { attachmentsOf, messageInput } from './attachments.ts';
import type { Envelope, MemberReply, MemberSession, SessionEvent } from './types.ts';

/** The text a sender is shown in place of a reply that did not come. */
export function messageRefused(member: string, reply: Exclude<MemberReply, { status: 'ok' }>): string {
  if (reply.status === 'limit-exceeded' || reply.status === 'failed') return `[${member}: ${reply.reason}]`;
  return `[${member}: ${reply.status === 'denied' ? 'message denied' : 'reply withheld'}: ${reply.reason}]`;
}

/** A local member: an agent session on its harness. */
export class LocalMemberSession implements MemberSession {
  readonly member: string;
  readonly #session: AgentSession;

  constructor(member: string, session: AgentSession) {
    this.member = member;
    this.#session = session;
  }

  async send(message: Envelope): Promise<MemberReply> {
    if (this.#session.ended) return { status: 'denied', reason: `${this.member}'s session has ended` };
    let result;
    try {
      result = await this.#session.turn(messageInput(message));
    } catch (error) {
      // An attachment outside the member's io.input refuses the message, like a guard would.
      if (error instanceof MediaError) return { status: 'denied', reason: error.message };
      throw error;
    }
    if (result.status === 'ok') {
      return {
        status: 'ok',
        text: result.text,
        ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
        ...(result.output !== undefined ? { output: result.output } : {}),
        ...(result.ui ? { ui: result.ui } : {}),
        ...attachmentsOf(result.parts),
        ...(result.switches ? { switches: result.switches } : {}),
      };
    }
    // What the call cost (real spend before the turn was withheld) still counts (§7.5).
    const spent = 'costUsd' in result && result.costUsd !== undefined ? { costUsd: result.costUsd } : {};
    // An answer that never matched the member's declared output is withheld like a denied response.
    if (result.status === 'invalid') return { status: 'withheld', reason: `${result.code}: ${result.reason}`, ...spent };
    return { status: result.status, reason: result.reason, ...spent };
  }

  async *stream(message: Envelope): AsyncIterable<SessionEvent> {
    const reply = await this.send(message);
    yield* replyEvents(reply);
  }

  stop(): Promise<void> {
    return this.#session.close();
  }
}

/** The events that close a member's answer: its typed output and ui tree, when it has them, then the reply. */
export function* replyEvents(reply: MemberReply): Generator<SessionEvent> {
  if (reply.status === 'ok' && reply.output !== undefined) yield { type: 'output', output: reply.output };
  if (reply.status === 'ok' && reply.ui) yield reply.ui;
  yield { type: 'reply', reply };
}

/** A remote member: one conversation (context) with the remote agent per run. */
export class RemoteMemberSession implements MemberSession {
  readonly member: string;
  readonly #connection: RemoteConnection;
  #contextId: string | undefined;

  constructor(member: string, connection: RemoteConnection) {
    this.member = member;
    this.#connection = connection;
  }

  async send(message: Envelope, signal?: AbortSignal): Promise<MemberReply> {
    const reply = await this.#connection.send(messageInput(message), { contextId: this.#contextId, signal });
    if (reply.contextId) this.#contextId = reply.contextId;
    return { status: 'ok', text: reply.text, ...(reply.output !== undefined ? { output: reply.output } : {}), ...attachmentsOf(reply.parts) };
  }

  async *stream(message: Envelope, signal?: AbortSignal): AsyncIterable<SessionEvent> {
    for await (const event of this.#connection.stream(messageInput(message), { contextId: this.#contextId, signal })) {
      if (event.type === 'delta') yield event;
      else {
        if (event.reply.contextId) this.#contextId = event.reply.contextId;
        yield* replyEvents({ status: 'ok', text: event.reply.text, ...(event.reply.output !== undefined ? { output: event.reply.output } : {}), ...attachmentsOf(event.reply.parts) });
      }
    }
  }

  async stop(): Promise<void> {}
}

/**
 * A delegate the lead's harness runs as a native sub-agent. The harness runs the model;
 * this runs the delegate's own session and turn events around each delegation, as an
 * agent session would, counts each delegation as a turn against the delegate's limits, and
 * stores the session and each delegation as a turn in the delegate agent's session store,
 * like a coordinated member's.
 *
 * The lead's own turn cost already includes what its native delegates spent (§7.5), so a
 * delegation's reply never carries `costUsd`: adding it on top of the lead's own reply
 * would double it. When the lead's harness can attribute a delegate's own usage separately
 * (`reportsUsage`), that usage is still reported informationally as `reportedCostUsd` (and
 * stored as the delegation's cost); when it cannot, `reportedCostUsd` is `null` (unknown,
 * never a misleading `0`).
 */
export class NativeDelegate {
  readonly #name: string;
  readonly #session: NativeSession;
  readonly #policy: Policy;
  readonly #meter: SessionMeter;
  readonly #reportsUsage: boolean;
  readonly #output: SessionOutput | undefined;
  #state: 'new' | 'open' | 'refused' | 'ended' = 'new';
  #endedBy: 'denied' | 'limit-exceeded' = 'denied';
  #turns: TurnStore | undefined;
  /** When the delegation in flight began, for its stored turn. */
  #at = '';
  #costBefore = 0;
  #answers = 0;

  constructor(name: string, session: NativeSession, reportsUsage: boolean) {
    this.#name = name;
    this.#session = session;
    this.#policy = session.plan.policy;
    this.#meter = session.plan.limits;
    this.#reportsUsage = reportsUsage;
    this.#output = session.output;
  }

  async before(task: string): Promise<Exclude<MemberReply, { status: 'ok' }> | undefined> {
    if (this.#state === 'new') {
      const start = await this.#policy.evaluate('on_session_start', { params: this.#session.plan.params, resumed: false });
      this.#state = start.verdict === 'deny' ? 'refused' : 'open';
      if (this.#state === 'refused') return { status: 'denied', reason: `on_session_start was denied${start.reason ? `: ${start.reason}` : ''}` };
      this.#turns = await this.#session.start();
    }
    if (this.#state !== 'open') return { status: 'denied', reason: `${this.#name}'s session has ended` };
    this.#at = new Date().toISOString();
    // Each delegation is one turn of the delegate's session, counted against its limits.
    try {
      await this.#meter.beginTurn();
    } catch (error) {
      if (!(error instanceof LimitExceededError)) throw error;
      const ended = this.#meter.sessionEnded;
      if (ended) this.#end('limit-exceeded');
      // Stored like a denied turn: the delegate never ran.
      await this.#store(task, { status: 'limit-exceeded', limit: error.limit, reason: error.message, ended, counters: this.#meter.counters });
      return { status: 'limit-exceeded', reason: error.message };
    }
    this.#costBefore = this.#meter.counters.costUsd;
    const before = await this.#policy.evaluate('before_turn', { input: task });
    if (before.verdict === 'allow') return undefined;
    const reason = before.reason ?? 'denied';
    await this.#store(task, { status: 'denied', event: 'before_turn', reason, ended: false });
    return { status: 'denied', reason };
  }

  async after(task: string, result: string): Promise<MemberReply> {
    let text = result;
    let extra: { output?: unknown; ui?: UiEvent } = {};
    const reportedCostUsd = this.#reportsUsage ? this.#meter.counters.costUsd - this.#costBefore : null;
    const spent = reportedCostUsd !== null ? { costUsd: reportedCostUsd } : {};
    if (this.#output) {
      // The harness ran the delegate, so there is no retry: an answer that does not match its declared output is withheld.
      const value = this.#output.slot.take();
      const errors = value === undefined ? (this.#output.spec.require ? ['no answer was given in the declared output'] : []) : outputErrors(this.#output.spec, value);
      if (errors.length > 0) {
        const reason = `output-invalid: ${errors.join('; ')}`;
        await this.#store(task, { status: 'invalid', event: 'output', code: 'output-invalid', reason, errors, ended: false, counters: this.#meter.counters, ...spent });
        return { status: 'withheld', reason, reportedCostUsd };
      }
      const shaped = await answer(this.#output.spec, { text, value, errors }, this.#policy, task, `${this.#name}:ui:${++this.#answers}`);
      text = shaped.text;
      extra = { ...(shaped.output !== undefined ? { output: shaped.output } : {}), ...(shaped.ui ? { ui: shaped.ui } : {}) };
    }
    const response = await this.#policy.evaluate('before_response', { input: task, response: text, ...extra });
    const after = await this.#policy.evaluate('after_turn', { input: task, response: response.verdict === 'allow' ? text : undefined });
    if (after.verdict === 'deny') this.#end('denied');
    const ended = this.#state === 'ended';
    if (response.verdict === 'deny') {
      const reason = response.reason ?? 'withheld';
      await this.#store(task, { status: 'withheld', event: 'before_response', reason, ended, counters: this.#meter.counters, ...spent });
      return { status: 'withheld', reason, reportedCostUsd };
    }
    await this.#store(task, { status: 'ok', text, parts: [{ type: 'text', text }], ended, counters: this.#meter.counters, ...spent, ...extra });
    return { status: 'ok', text, ...extra, reportedCostUsd };
  }

  async stop(): Promise<void> {
    if (this.#state === 'new' || this.#state === 'refused') return;
    const ended = this.#state === 'ended';
    this.#state = 'ended';
    await this.#policy.evaluate('on_session_end', { reason: ended ? this.#endedBy : 'closed', counters: this.#meter.counters, resumed: false });
  }

  #end(by: 'denied' | 'limit-exceeded'): void {
    this.#state = 'ended';
    this.#endedBy = by;
  }

  /** Store the delegation as a turn of the delegate's session, with its counters after it. */
  async #store(task: string, result: TurnResult): Promise<void> {
    await this.#turns!.append(this.#at, task, result, this.#meter.counters);
  }
}
