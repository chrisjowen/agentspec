import { randomUUID } from 'node:crypto';
import { checkAppend, filterSessions, SessionStoreError, withTurns, type NewSession, type SessionFilter, type SessionRecord, type SessionStore, type StoredSession, type TurnRecord } from './types.ts';

/**
 * Keeps sessions in process memory: the default, and for tests. Not durable. It holds at
 * most `maxSessions` (default 1000); creating one more drops the least recently updated.
 */
export class MemorySessionStore implements SessionStore {
  readonly durable = false;
  readonly #sessions = new Map<string, StoredSession>();
  readonly #now: () => Date;
  readonly #max: number;

  constructor(options: { now?: () => Date; maxSessions?: number } = {}) {
    this.#now = options.now ?? (() => new Date());
    this.#max = options.maxSessions ?? 1000;
  }

  async create(session: NewSession): Promise<SessionRecord> {
    const id = session.id ?? randomUUID();
    if (this.#sessions.has(id)) throw new SessionStoreError('conflict', `session ${id} already exists`);
    const at = this.#now().toISOString();
    const record: SessionRecord = { ...structuredClone(session), version: 1, id, createdAt: at, updatedAt: at, status: 'active', turns: 0 };
    this.#sessions.set(id, { session: record, turns: [] });
    while (this.#sessions.size > this.#max) this.#sessions.delete(this.#oldest());
    return structuredClone(record);
  }

  async appendTurn(id: string, turn: TurnRecord): Promise<void> {
    const stored = this.#sessions.get(id);
    if (!stored) throw new SessionStoreError('not-found', `no session ${id}`);
    if (checkAppend(id, stored.turns, turn) === 'retry') return;
    stored.turns.push(structuredClone(turn));
    stored.session = withTurns(stored.session, stored.turns);
    // Map order is recency order: move the session to the end.
    this.#sessions.delete(id);
    this.#sessions.set(id, stored);
  }

  #oldest(): string {
    return this.#sessions.keys().next().value!;
  }

  async load(id: string): Promise<StoredSession | undefined> {
    const stored = this.#sessions.get(id);
    return stored ? structuredClone(stored) : undefined;
  }

  async list(filter?: SessionFilter): Promise<SessionRecord[]> {
    return filterSessions([...this.#sessions.values()].map((s) => structuredClone(s.session)), filter);
  }

  async delete(id: string): Promise<void> {
    this.#sessions.delete(id);
  }
}
