import { randomUUID } from 'node:crypto';
import { checkAppend, filterSessions, SessionStoreError, withTurns, type NewSession, type SessionFilter, type SessionRecord, type SessionStore, type StoredSession, type TurnRecord } from './types.ts';

/** Keeps sessions in process memory: the default, and for tests. Not durable. */
export class MemorySessionStore implements SessionStore {
  readonly durable = false;
  readonly #sessions = new Map<string, StoredSession>();
  readonly #now: () => Date;

  constructor(options: { now?: () => Date } = {}) {
    this.#now = options.now ?? (() => new Date());
  }

  async create(session: NewSession): Promise<SessionRecord> {
    const id = session.id ?? randomUUID();
    if (this.#sessions.has(id)) throw new SessionStoreError('conflict', `session ${id} already exists`);
    const at = this.#now().toISOString();
    const record: SessionRecord = { ...structuredClone(session), version: 1, id, generation: randomUUID(), createdAt: at, updatedAt: at, status: 'active', turns: 0 };
    this.#sessions.set(id, { session: record, turns: [] });
    return structuredClone(record);
  }

  async appendTurn(id: string, generation: string, turn: TurnRecord): Promise<void> {
    const stored = this.#sessions.get(id);
    if (!stored) throw new SessionStoreError('not-found', `no session ${id}`);
    if (stored.session.generation !== generation) throw new SessionStoreError('not-found', `session ${id} was deleted and replaced; this is a different session`);
    if (checkAppend(id, stored.turns, turn) === 'retry') return;
    stored.turns.push(structuredClone(turn));
    stored.session = withTurns(stored.session, stored.turns);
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
