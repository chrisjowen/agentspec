import { LimitExceededError, type SessionMeter } from '../limits.ts';
import type { Policy } from '../policy.ts';
import type { RemoteConnection } from '../remote.ts';
import type { AgentSession } from '../runtime.ts';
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
    const result = await this.#session.turn(message.content);
    if (result.status === 'ok') {
      return { status: 'ok', text: result.text, ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}), ...(result.switches ? { switches: result.switches } : {}) };
    }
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
export class RemoteMemberSession implements MemberSession {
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
export class NativeDelegate {
  readonly #name: string;
  readonly #policy: Policy;
  readonly #params: Record<string, unknown>;
  readonly #meter: SessionMeter;
  #state: 'new' | 'open' | 'refused' | 'ended' = 'new';
  #costBefore = 0;

  constructor(name: string, policy: Policy, params: Record<string, unknown>, meter: SessionMeter) {
    this.#name = name;
    this.#policy = policy;
    this.#params = params;
    this.#meter = meter;
  }

  async before(task: string): Promise<Exclude<MemberReply, { status: 'ok' }> | undefined> {
    if (this.#state === 'new') {
      const start = await this.#policy.evaluate('on_session_start', { params: this.#params });
      this.#state = start.verdict === 'deny' ? 'refused' : 'open';
      if (this.#state === 'refused') return { status: 'denied', reason: `on_session_start was denied${start.reason ? `: ${start.reason}` : ''}` };
    }
    if (this.#state !== 'open') return { status: 'denied', reason: `${this.#name}'s session has ended` };
    // Each delegation is one turn of the delegate's session, counted against its limits.
    try {
      await this.#meter.beginTurn();
    } catch (error) {
      if (!(error instanceof LimitExceededError)) throw error;
      if (this.#meter.sessionEnded) this.#state = 'ended';
      return { status: 'limit-exceeded', reason: error.message };
    }
    this.#costBefore = this.#meter.counters.costUsd;
    const before = await this.#policy.evaluate('before_turn', { input: task });
    return before.verdict === 'deny' ? { status: 'denied', reason: before.reason ?? 'denied' } : undefined;
  }

  async after(task: string, text: string): Promise<MemberReply> {
    const response = await this.#policy.evaluate('before_response', { input: task, response: text });
    const after = await this.#policy.evaluate('after_turn', { input: task, response: response.verdict === 'allow' ? text : undefined });
    if (after.verdict === 'deny') this.#state = 'ended';
    if (response.verdict === 'deny') return { status: 'withheld', reason: response.reason ?? 'withheld' };
    // What this delegation cost counts against the calling session too (§7.5), as a coordinated reply's does.
    const costUsd = this.#meter.counters.costUsd - this.#costBefore;
    return { status: 'ok', text, ...(costUsd > 0 ? { costUsd } : {}) };
  }

  async stop(): Promise<void> {
    if (this.#state === 'new' || this.#state === 'refused') return;
    const ended = this.#state === 'ended';
    this.#state = 'ended';
    await this.#policy.evaluate('on_session_end', { reason: ended ? 'denied' : 'closed' });
  }
}
