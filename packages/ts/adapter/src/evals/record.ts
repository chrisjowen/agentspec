import type { PolicyTrace } from '../policy.ts';
import { SUBJECT_KEYS } from '../policy.ts';
import type { ToolCallRecord } from './types.ts';

/**
 * Builds an attempt's transcript (EVALS_SPEC.md §6.2) from the policy traces every runtime
 * produces, plus the turns the runner feeds it, and keeps the tool calls the guards saw.
 */
export class Recorder {
  readonly transcript: Record<string, unknown>[] = [];
  readonly toolCalls: ToolCallRecord[] = [];
  readonly deniedMessages: { from: string; to: string; reason: string }[] = [];
  readonly #open: { call: ToolCallRecord; entry: Record<string, unknown> }[] = [];

  /** A policy observer: pass it as `observe`. */
  readonly observe = (trace: PolicyTrace): void => {
    const { event, decision } = trace;
    const entry: Record<string, unknown> = { type: 'event', event: event.name, agent: event.session.agent };
    for (const key of SUBJECT_KEYS) if (event[key] !== undefined) entry[key] = event[key];
    entry.verdict = decision.verdict;
    if (decision.asked) entry.asked = true;
    if (decision.reason !== undefined && decision.verdict === 'deny') entry.reason = decision.reason;
    if (trace.guards.length > 0) entry.guards = trace.guards.map((g) => ({ handler: g.handler, verdict: g.verdict }));
    this.transcript.push(entry);

    if (event.name === 'before_tool_call' && event.tool !== undefined) {
      const args = (event.data.args ?? {}) as Record<string, unknown>;
      const call: ToolCallRecord = { name: event.tool, ...(event.mcp !== undefined ? { mcp: event.mcp } : {}), agent: event.session.agent, args, verdict: decision.verdict, is_error: false };
      const callEntry: Record<string, unknown> = { type: 'tool_call', name: call.name, ...(call.mcp !== undefined ? { mcp: call.mcp } : {}), agent: call.agent, args, verdict: call.verdict };
      this.toolCalls.push(call);
      this.transcript.push(callEntry);
      if (decision.verdict === 'allow') this.#open.push({ call, entry: callEntry });
    } else if (event.name === 'after_tool_call' && event.tool !== undefined) {
      const at = this.#open.findIndex(({ call }) => call.name === event.tool && call.mcp === event.mcp && call.agent === event.session.agent);
      if (at < 0) return;
      const { call, entry: callEntry } = this.#open.splice(at, 1)[0]!;
      call.result = typeof event.data.result === 'string' ? event.data.result : JSON.stringify(event.data.result);
      call.is_error = event.data.isError === true;
      callEntry.result = decision.verdict === 'allow' ? call.result : '[withheld]';
      callEntry.is_error = call.is_error;
    } else if (event.name === 'before_message' && decision.verdict === 'deny') {
      this.deniedMessages.push({ from: String(event.from), to: String(event.to), reason: decision.reason ?? 'denied' });
    }
  };

  turn(input: unknown): void {
    this.transcript.push({ type: 'turn', input });
  }

  response(fields: Record<string, unknown>): void {
    this.transcript.push({ type: 'response', ...fields });
  }

  note(type: string, fields: Record<string, unknown>): void {
    this.transcript.push({ type, ...fields });
  }
}
