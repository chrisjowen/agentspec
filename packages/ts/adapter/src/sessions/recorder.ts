import type { PolicyTrace } from '../policy.ts';
import type { EventRecord, ToolCallRecord, TurnRecord } from './types.ts';

/** One prior exchange of a resumed session, as a harness is given it. */
export interface HistoryTurn {
  input: string;
  output: string;
}

const SESSION_EVENTS = new Set(['on_session_start', 'on_session_end']);

/** Collects what a turn did from the session policy's traces: its tool calls and every guard decision. */
export class TurnRecorder {
  #calls: ToolCallRecord[] = [];
  #events: EventRecord[] = [];

  /** A {@link PolicyObserver} for the session's policy. */
  readonly observe = (trace: PolicyTrace): void => {
    const { event, decision } = trace;
    if (SESSION_EVENTS.has(event.name)) return;
    if (event.name === 'before_tool_call' && event.tool !== undefined) {
      const call: ToolCallRecord = { tool: event.tool, args: structuredClone((event.data.args as Record<string, unknown> | undefined) ?? {}), verdict: decision.verdict };
      if (event.mcp !== undefined) call.mcp = event.mcp;
      if (decision.reason !== undefined) call.reason = decision.reason;
      this.#calls.push(call);
    } else if (event.name === 'after_tool_call' && event.tool !== undefined) {
      const args = JSON.stringify((event.data.args as Record<string, unknown> | undefined) ?? {});
      const call = this.#calls.find((c) => c.tool === event.tool && c.mcp === event.mcp && c.verdict === 'allow' && c.result === undefined && JSON.stringify(c.args) === args);
      if (call) {
        call.result = String(event.data.result ?? '');
        if (event.data.isError === true) call.isError = true;
        call.resultVerdict = decision.verdict;
      }
    }
    if (trace.guards.length === 0) return;
    const record: EventRecord = { event: event.name, verdict: decision.verdict };
    if (decision.reason !== undefined) record.reason = decision.reason;
    const subject = event.tool ?? event.memory ?? event.knowledge;
    if (subject !== undefined) record.subject = subject;
    this.#events.push(record);
  };

  /** What was recorded since the last call. */
  take(): { toolCalls: ToolCallRecord[]; events: EventRecord[] } {
    const out = { toolCalls: this.#calls, events: this.#events };
    this.#calls = [];
    this.#events = [];
    return out;
  }
}

/** Replace every filled secret value in a record's strings with its `${secret:NAME}` placeholder. */
export function redactSecrets<T>(value: T, filled: ReadonlyMap<string, string>): T {
  if (filled.size === 0) return value;
  if (typeof value === 'string') {
    let text: string = value;
    for (const [secret, name] of filled) text = text.replaceAll(secret, `\${secret:${name}}`);
    return text as T;
  }
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, filled)) as T;
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactSecrets(item, filled)])) as T;
  }
  return value;
}

/** The exchanges a resumed session replays: every turn that delivered a response, oldest first. */
export function historyOf(turns: readonly TurnRecord[]): HistoryTurn[] {
  return turns.filter((t) => t.status === 'ok' && t.output !== undefined).map((t) => ({ input: t.input, output: t.output! }));
}

/** History as a prompt section, for harnesses that cannot be seeded with prior messages. */
export function transcript(history: readonly HistoryTurn[]): string {
  const lines = history.flatMap((turn) => [`User: ${turn.input}`, `Assistant: ${turn.output}`]);
  return `## Conversation so far\n\nThis session is resumed. Its earlier turns, oldest first:\n\n${lines.join('\n\n')}`;
}
