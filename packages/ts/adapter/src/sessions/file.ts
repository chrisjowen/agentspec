import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, rm, stat, truncate, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkAppend, filterSessions, SessionStoreError, withTurns, type NewSession, type SessionFilter, type SessionRecord, type SessionStore, type StoredSession, type TurnRecord } from './types.ts';

export const LOCK_STALE_MS = 30_000;
export const LOCK_WAIT_MS = 10_000;
export const LOCK_REFRESH_MS = 10_000;

/**
 * Keeps each session as a JSON Lines file, `<dir>/<agent>/<id>.jsonl` (names percent-encoded):
 * the first line is the session record, each further line one turn. A turn is one appended
 * line; writers take `<file>.lock` (created exclusively) around each append, so concurrent
 * processes keep turns in order. A last line cut short by a crash is ignored on load.
 */
export class FileSessionStore implements SessionStore {
  readonly durable = true;
  readonly dir: string;
  readonly #now: () => Date;

  constructor(dir: string, options: { now?: () => Date } = {}) {
    this.dir = dir;
    this.#now = options.now ?? (() => new Date());
  }

  async create(session: NewSession): Promise<SessionRecord> {
    const id = session.id ?? randomUUID();
    if ((await this.#find(id)) !== undefined) throw new SessionStoreError('conflict', `session ${id} already exists`);
    const at = this.#now().toISOString();
    const { id: _ignored, ...rest } = session;
    const record: SessionRecord = { ...structuredClone(rest), version: 1, id, createdAt: at, updatedAt: at, status: 'active', turns: 0 };
    await mkdir(join(this.dir, encodeURIComponent(session.agent)), { recursive: true });
    try {
      await writeFile(this.#file(session.agent, id), `${JSON.stringify(header(record))}\n`, { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new SessionStoreError('conflict', `session ${id} already exists`);
      throw error;
    }
    return record;
  }

  async appendTurn(id: string, turn: TurnRecord): Promise<void> {
    const file = await this.#find(id);
    if (file === undefined) throw new SessionStoreError('not-found', `no session ${id}`);
    await withLock(file, async () => {
      const stored = await readSession(file, id).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new SessionStoreError('not-found', `no session ${id}`);
        throw error;
      });
      if (checkAppend(id, stored.turns, turn) === 'retry') return;
      // Drop a torn last line before appending, so the new turn starts on a line of its own.
      const text = await readFile(file, 'utf8');
      if (!text.endsWith('\n')) await truncate(file, Buffer.byteLength(text.slice(0, text.lastIndexOf('\n') + 1)));
      await appendFile(file, `${JSON.stringify(turn)}\n`);
    });
  }

  async load(id: string): Promise<StoredSession | undefined> {
    const file = await this.#find(id);
    return file === undefined ? undefined : readSession(file, id);
  }

  async list(filter?: SessionFilter): Promise<SessionRecord[]> {
    const records: SessionRecord[] = [];
    for (const agent of await entries(this.dir)) {
      if (filter?.agent !== undefined && agent !== encodeURIComponent(filter.agent)) continue;
      for (const name of await entries(join(this.dir, agent))) {
        if (!name.endsWith('.jsonl')) continue;
        records.push((await readSession(join(this.dir, agent, name), decodeURIComponent(name.slice(0, -'.jsonl'.length)))).session);
      }
    }
    return filterSessions(records, filter);
  }

  async delete(id: string): Promise<void> {
    const file = await this.#find(id);
    if (file === undefined) return;
    await withLock(file, async () => {
      await rm(file, { force: true });
    });
  }

  #file(agent: string, id: string): string {
    return join(this.dir, encodeURIComponent(agent), `${encodeURIComponent(id)}.jsonl`);
  }

  async #find(id: string): Promise<string | undefined> {
    const name = `${encodeURIComponent(id)}.jsonl`;
    for (const agent of await entries(this.dir)) {
      const file = join(this.dir, agent, name);
      if (await exists(file)) return file;
    }
    return undefined;
  }
}

/** The fixed fields of a session record: what the first line of its file holds. */
function header(record: SessionRecord): Omit<SessionRecord, 'updatedAt' | 'status' | 'turns'> {
  const { updatedAt: _u, status: _s, turns: _t, ...rest } = record;
  return rest;
}

async function readSession(file: string, id: string): Promise<StoredSession> {
  const text = await readFile(file, 'utf8');
  const lines = text.split('\n');
  // Everything before the last newline is complete; anything after it is a torn write.
  const complete = lines.slice(0, -1).filter((line) => line.trim() !== '');
  const parsed: unknown[] = [];
  for (const [i, line] of complete.entries()) {
    try {
      parsed.push(JSON.parse(line));
    } catch {
      throw new SessionStoreError('corrupt', `${file}: line ${i + 1} is not JSON`);
    }
  }
  const [first, ...turns] = parsed as [Omit<SessionRecord, 'updatedAt' | 'status' | 'turns'> | undefined, ...TurnRecord[]];
  if (!first || first.id !== id || first.version !== 1) throw new SessionStoreError('corrupt', `${file}: not a session record for ${id}`);
  return { session: withTurns({ ...first, updatedAt: first.createdAt, status: 'active', turns: 0 }, turns), turns };
}

async function entries(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Run `fn` holding `<file>.lock`, written with a unique owner token and renewed on `LOCK_REFRESH_MS`
 * while held. A lock older than 30 seconds, with no renewal, is taken to be left by a crashed writer.
 * Released only if it still carries this call's own token, so a reclaimed lock is never torn down
 * from under its new holder.
 */
export async function withLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const lock = `${file}.lock`;
  const owner = randomUUID();
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await writeFile(lock, owner, { flag: 'wx' });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (age > LOCK_STALE_MS) await rm(lock, { force: true });
      else if (Date.now() > deadline) throw new SessionStoreError('conflict', `${file} is locked by another writer`);
      else await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  const refresh = setInterval(() => {
    readFile(lock, 'utf8')
      .then((current) => (current === owner ? utimes(lock, new Date(), new Date()) : undefined))
      .catch(() => {});
  }, LOCK_REFRESH_MS);
  refresh.unref();
  try {
    return await fn();
  } finally {
    clearInterval(refresh);
    const current = await readFile(lock, 'utf8').catch(() => undefined);
    if (current === owner) await rm(lock, { force: true });
  }
}
