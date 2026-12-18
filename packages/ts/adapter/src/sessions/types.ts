import type { Usage } from '../limits.ts';
import type { Identity } from '../memory/types.ts';

/** A stored session: who it is for and what it ran, never its turns' contents. Version 1. */
export interface SessionRecord {
  version: 1;
  id: string;
  /** An opaque token the store assigns at creation, distinct from any earlier session this id held. appendTurn checks it, so a call made against a session that was deleted and recreated under the same id is refused rather than landing on the new one. */
  generation: string;
  /** The agent's name. */
  agent: string;
  /** Content hash of the agent file the session started with. */
  agentHash?: string;
  /** Hash of the lock the agent's references were held to, when there was one. */
  lockHash?: string;
  params: Record<string, unknown>;
  identity?: Identity;
  /** The agent's `session.retention`, as written: advisory; a store or runtime MAY delete the session once it has passed. */
  retention?: string;
  createdAt: string;
  /** The time of the last turn, or `createdAt`. */
  updatedAt: string;
  /** `ended` once an `after_turn` guard denied or a limit ended the session (§7.5): it cannot be resumed. */
  status: 'active' | 'ended';
  /** How many turns are stored. */
  turns: number;
}

/** What `create` is given; the store fills in the generation, times, status and the turn count. */
export type NewSession = Omit<SessionRecord, 'version' | 'id' | 'generation' | 'createdAt' | 'updatedAt' | 'status' | 'turns'> & { id?: string };

/** One tool call of a turn, as the agent's guards saw it. */
export interface ToolCallRecord {
  tool: string;
  mcp?: string;
  args: Record<string, unknown>;
  /** `before_tool_call`'s decision; a denied call never ran. */
  verdict: 'allow' | 'deny';
  reason?: string;
  /** The result, as the tool returned it (also when `after_tool_call` withheld it from the model). */
  result?: string;
  isError?: boolean;
  /** `after_tool_call`'s decision. */
  resultVerdict?: 'allow' | 'deny';
}

/** One guard decision taken during a turn. */
export interface EventRecord {
  event: string;
  verdict: 'allow' | 'deny';
  reason?: string;
  /** The tool, memory or knowledge source the event was about. */
  subject?: string;
}

/** One completed turn. Streamed deltas are not stored, only the finished turn. Version 1. */
export interface TurnRecord {
  version: 1;
  /** 0-based position in the session; `appendTurn` is idempotent per index. */
  index: number;
  at: string;
  /** The user's input as given: its text parts, joined (file parts, and recalled memory and knowledge, are not stored). */
  input: string;
  /**
   * `invalid`: the answer never matched the agent's declared output (§5.4); `limit-exceeded`: a
   * limit ended the turn (§7.5); `failed`: the model failed and fallback could not recover (§5.6).
   * Every status but `ok` says why in `reason`.
   */
  status: 'ok' | 'denied' | 'withheld' | 'invalid' | 'limit-exceeded' | 'failed';
  /** The response, when one was delivered. */
  output?: string;
  reason?: string;
  /** True when an `after_turn` guard denied, or a limit ended the session: the session ended with this turn. */
  ended: boolean;
  toolCalls: ToolCallRecord[];
  events: EventRecord[];
  /** Ids of memories written during the turn, for audit. */
  memoryWrites?: string[];
  /** What the turn cost, when the harness reported it (a withheld or invalid answer was still paid for). */
  costUsd?: number;
  /** The session's counters after the turn (§7.5): a resumed session continues from the last stored ones, so resuming does not reset a budget. */
  counters?: Usage;
}

/** A session and its turns, in order. */
export interface StoredSession {
  session: SessionRecord;
  turns: TurnRecord[];
}

export interface SessionFilter {
  agent?: string;
  /** Only sessions last updated before this ISO 8601 time. */
  before?: string;
  limit?: number;
}

export type SessionStoreErrorCode = 'not-found' | 'conflict' | 'corrupt';

/** A store refused an operation: an unknown session, a turn out of order or a duplicate id, or unreadable data. */
export class SessionStoreError extends Error {
  readonly code: SessionStoreErrorCode;
  constructor(code: SessionStoreErrorCode, message: string) {
    super(message);
    this.name = 'SessionStoreError';
    this.code = code;
  }
}

/**
 * Where agent sessions are kept, so a conversation survives a restart and can be resumed on
 * any harness. The runtime appends each finished turn; resuming replays them into a new
 * harness session. Implement it over any backend; memory and file stores ship here.
 */
export interface SessionStore {
  /** Whether sessions survive a restart. An agent or crew with `session.durable: true` refuses a store that is not. */
  readonly durable: boolean;
  /** Store a new session. An id that is already taken is a `conflict`. */
  create(session: NewSession): Promise<SessionRecord>;
  /**
   * Append the next turn, atomically and in order: `turn.index` must equal the stored turn
   * count. Appending an index that is already stored with the same content does nothing (a
   * retry); with other content it is a `conflict`. An unknown session is `not-found`, and so is
   * `generation` not matching the session currently stored under `id` (it was deleted and a new
   * session created with the same id).
   */
  appendTurn(id: string, generation: string, turn: TurnRecord): Promise<void>;
  load(id: string): Promise<StoredSession | undefined>;
  /** Sessions, most recently updated first. */
  list(filter?: SessionFilter): Promise<SessionRecord[]>;
  /** Delete a session and its turns for good. Deleting an unknown id does nothing. */
  delete(id: string): Promise<void>;
}

/** The session record as stored turns change it. */
export function withTurns(session: SessionRecord, turns: readonly TurnRecord[]): SessionRecord {
  const last = turns.at(-1);
  return { ...session, turns: turns.length, updatedAt: last?.at ?? session.createdAt, status: last?.ended ? 'ended' : 'active' };
}

/** Whether `turn` can be appended after `turns`: `append`, `retry` (already stored, identical) or a conflict message. */
export function checkAppend(id: string, turns: readonly TurnRecord[], turn: TurnRecord): 'append' | 'retry' {
  if (turn.index === turns.length) return 'append';
  const stored = turns[turn.index];
  if (stored && sameJson(stored, turn)) return 'retry';
  throw new SessionStoreError('conflict', `session ${id} has ${turns.length} turns; cannot append turn ${turn.index}`);
}

/**
 * Whether two JSON values are the same: object members in any order, array items in order, and a
 * member set to `undefined` the same as one left out (as `JSON.stringify` writes them).
 */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => sameJson(item, b[i]));
  }
  const members = (value: object) => Object.entries(value).filter(([, v]) => v !== undefined);
  const left = members(a);
  const right = new Map(members(b));
  return left.length === right.size && left.every(([key, value]) => right.has(key) && sameJson(value, right.get(key)));
}

/** Apply a {@link SessionFilter} to session records. */
export function filterSessions(records: SessionRecord[], filter: SessionFilter = {}): SessionRecord[] {
  const out = records
    .filter((r) => (filter.agent === undefined || r.agent === filter.agent) && (filter.before === undefined || r.updatedAt < filter.before))
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.id.localeCompare(b.id)));
  return filter.limit !== undefined ? out.slice(0, filter.limit) : out;
}
