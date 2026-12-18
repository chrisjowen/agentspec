import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, rename, rm, rmdir, stat, truncate, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkAppend, filterSessions, SessionStoreError, withTurns, type NewSession, type SessionFilter, type SessionRecord, type SessionStore, type StoredSession, type TurnRecord } from './types.ts';

export const LOCK_STALE_MS = 30_000;
export const LOCK_WAIT_MS = 10_000;
export const LOCK_REFRESH_MS = 10_000;

/** The folder of id reservations. `@` is always percent-encoded in an agent's folder name, so no agent's folder can be it. */
const IDS = '@ids';

/**
 * A file name for a session id or agent name that no two values share, even on a case-insensitive
 * file system: percent-encoded as `encodeURIComponent` does, with every upper-case letter
 * percent-encoded too, so `UserA` (`%55ser%41`) and `usera` never fold onto the same file.
 */
export function fileName(value: string): string {
  return encodeURIComponent(value).replace(/%[0-9A-F]{2}|[A-Z]/g, (match) => (match.length === 3 ? match : `%${match.charCodeAt(0).toString(16).toUpperCase()}`));
}

/**
 * Keeps each session as a JSON Lines file, `<dir>/<agent>/<id>.jsonl` (names percent-encoded):
 * the first line is the session record, each further line one turn. `<dir>/@ids/<id>`, created
 * exclusively and holding the agent's name, reserves an id across agents, so two agents can never
 * both take one id and a session is found without searching. A turn is one appended line; writers
 * hold `<file>.lock` around each append, so concurrent processes keep turns in order. A last line
 * cut short by a crash is ignored on load.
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
    const at = this.#now().toISOString();
    const { id: _ignored, ...rest } = session;
    const record: SessionRecord = { ...structuredClone(rest), version: 1, id, generation: randomUUID(), createdAt: at, updatedAt: at, status: 'active', turns: 0 };
    await mkdir(join(this.dir, IDS), { recursive: true });
    try {
      await writeFile(this.#reservation(id), session.agent, { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new SessionStoreError('conflict', `session ${id} already exists`);
      throw error;
    }
    // Same per-id lock appendTurn and delete hold, so a write racing a reused id's delete and
    // re-create always sees a session file either fully gone or fully this one, never a stale append.
    const file = this.#file(session.agent, id);
    try {
      await mkdir(join(this.dir, fileName(session.agent)), { recursive: true });
      await withLock(file, () => writeFile(file, `${JSON.stringify(header(record))}\n`, { flag: 'wx' }));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new SessionStoreError('conflict', `session ${id} already exists`);
      // Give the id back: no session was stored under it.
      await rm(this.#reservation(id), { force: true });
      throw error;
    }
    return record;
  }

  async appendTurn(id: string, generation: string, turn: TurnRecord): Promise<void> {
    const file = await this.#find(id);
    if (file === undefined) throw new SessionStoreError('not-found', `no session ${id}`);
    await withLock(file, async () => {
      const stored = await readSession(file, id).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new SessionStoreError('not-found', `no session ${id}`);
        throw error;
      });
      if (stored.session.generation !== generation) throw new SessionStoreError('not-found', `session ${id} was deleted and replaced; this is a different session`);
      if (checkAppend(id, stored.turns, turn) === 'retry') return;
      // Drop a torn last line before appending, so the new turn starts on a line of its own.
      const data = await readFile(file);
      if (data.at(-1) !== NEWLINE) await truncate(file, data.lastIndexOf(NEWLINE) + 1);
      await appendFile(file, `${JSON.stringify(turn)}\n`);
    });
  }

  async load(id: string): Promise<StoredSession | undefined> {
    const file = await this.#find(id);
    if (file === undefined) return undefined;
    return readSession(file, id).catch((error) => {
      // A reservation whose session was never written (a crash between the two) holds no session.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    });
  }

  async list(filter?: SessionFilter): Promise<SessionRecord[]> {
    const records: SessionRecord[] = [];
    for (const agent of await entries(this.dir)) {
      if (agent === IDS || (filter?.agent !== undefined && agent !== fileName(filter.agent))) continue;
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
      // Only this lock's holder frees a reservation naming this agent, so it is checked again here:
      // another delete may have freed it, and another agent taken the id, while this one waited.
      if ((await this.#find(id)) !== file) return;
      await rm(file, { force: true });
      await rm(this.#reservation(id), { force: true });
    });
  }

  #file(agent: string, id: string): string {
    return join(this.dir, fileName(agent), `${fileName(id)}.jsonl`);
  }

  #reservation(id: string): string {
    return join(this.dir, IDS, fileName(id));
  }

  /** The file of session `id`, from its reservation, or undefined when no agent holds the id. */
  async #find(id: string): Promise<string | undefined> {
    try {
      return this.#file(await readFile(this.#reservation(id), 'utf8'), id);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }
}

const NEWLINE = 0x0a;
const utf8 = new TextDecoder('utf-8', { fatal: true });

/** The fixed fields of a session record: what the first line of its file holds. */
function header(record: SessionRecord): Omit<SessionRecord, 'updatedAt' | 'status' | 'turns'> {
  const { updatedAt: _u, status: _s, turns: _t, ...rest } = record;
  return rest;
}

async function readSession(file: string, id: string): Promise<StoredSession> {
  const data = await readFile(file);
  // Everything before the last newline is complete; anything after it is a torn write, which may
  // stop part-way through a character, so lines are split as bytes and only complete ones decoded.
  const parsed: unknown[] = [];
  for (let start = 0, end = data.indexOf(NEWLINE), line = 1; end !== -1; start = end + 1, end = data.indexOf(NEWLINE, start), line++) {
    try {
      const text = utf8.decode(data.subarray(start, end));
      if (text.trim() !== '') parsed.push(JSON.parse(text));
    } catch {
      throw new SessionStoreError('corrupt', `${file}: line ${line} is not JSON`);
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

/** What renaming a staged lock into place fails with while another writer holds the lock. */
const HELD = new Set(['EEXIST', 'ENOTEMPTY', 'EPERM', 'ENOTDIR']);

/**
 * Run `fn` holding `<file>.lock`: a directory holding one file, named by its holder's unique token.
 * A writer stages that directory under its own name and renames it into place, which only one
 * writer can do, so a held lock always carries its token. The holder touches its token every
 * `LOCK_REFRESH_MS`; a token untouched for `LOCK_STALE_MS` was left by a crashed writer, and a
 * waiter reclaims the lock by deleting that token (which only one waiter can do, and never to a
 * newer holder's token, which has another name) and then the empty directory. Release deletes only
 * the caller's own token, so a lock reclaimed from a stalled holder is never torn down by it.
 */
export async function withLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const lock = `${file}.lock`;
  const owner = randomUUID();
  const staged = `${lock}.${owner}`;
  const token = join(lock, owner);
  await mkdir(staged);
  await writeFile(join(staged, owner), '');
  try {
    await acquire(file, lock, staged);
  } catch (error) {
    await rm(staged, { recursive: true, force: true });
    throw error;
  }
  const refresh = setInterval(() => {
    const now = new Date();
    utimes(token, now, now).catch(() => {});
  }, LOCK_REFRESH_MS);
  refresh.unref();
  try {
    return await fn();
  } finally {
    clearInterval(refresh);
    // Gone when the lock was reclaimed: then the lock is another writer's, and is left alone.
    const released = await unlink(token).then(() => true, () => false);
    // Fails, as it should, once another writer has renamed its own lock into place.
    if (released) await rmdir(lock).catch(() => {});
  }
}

async function acquire(file: string, lock: string, staged: string): Promise<void> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await rename(staged, lock);
      return;
    } catch (error) {
      if (!HELD.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
    const cleared = await reclaim(lock);
    if (Date.now() > deadline) throw new SessionStoreError('conflict', `${file} is locked by another writer`);
    if (!cleared) await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Clear what a crashed writer left in `lock`: a stale token, or an empty directory. True when the lock may now be free. */
async function reclaim(lock: string): Promise<boolean> {
  let tokens: string[];
  try {
    tokens = await readdir(lock);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
  let cleared = tokens.length === 0;
  for (const name of tokens) {
    const age = await stat(join(lock, name)).then((s) => Date.now() - s.mtimeMs, () => 0);
    if (age > LOCK_STALE_MS && (await unlink(join(lock, name)).then(() => true, () => false))) cleared = true;
  }
  // A held lock is never empty, so this only ever removes a lock its holder has left.
  if (cleared) await rmdir(lock).catch(() => {});
  return cleared;
}
