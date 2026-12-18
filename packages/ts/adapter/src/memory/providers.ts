import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { KnowledgeDocument } from '../types.ts';
import { withLock } from '../sessions/file.ts';
import { passages, rank } from './lexical.ts';
import type { KnowledgeHit, KnowledgeProvider, MemoryItem, MemoryProvider, MemoryRequest, ScopeKey } from './types.ts';

const sameScope = (a: ScopeKey, b: ScopeKey) => a.scope === b.scope && a.id === b.id;
const expired = (item: { createdAt: string }, retentionMs: number | undefined, now: number) => retentionMs !== undefined && now - Date.parse(item.createdAt) > retentionMs;

export interface MemoryProviderOptions {
  /** For `write: auto`: the facts worth keeping from a finished turn. Without it the provider cannot back `write: auto`. */
  extract?: ((input: string, response: string) => string[] | Promise<string[]>) | undefined;
  /** The clock, for tests. */
  now?: (() => Date) | undefined;
}

/** Keeps memories in process memory, ranked lexically: for tests, examples and the conformance suite. */
export class InMemoryMemoryProvider implements MemoryProvider {
  readonly #items: (MemoryItem & { memory: string })[] = [];
  readonly #options: MemoryProviderOptions;
  #ids = 0;
  readonly extract?: MemoryProvider['extract'];

  constructor(options: MemoryProviderOptions = {}) {
    this.#options = options;
    const extract = options.extract;
    if (extract) this.extract = async (request) => [...(await extract(request.input, request.response))];
  }

  /** Store an item as it is, for fixtures: `createdAt` defaults to now. */
  seed(memory: string, item: { text: string; scope: ScopeKey; createdAt?: string; id?: string }): MemoryItem {
    const stored = { memory, id: item.id ?? `m${++this.#ids}`, text: item.text, scope: { ...item.scope }, createdAt: item.createdAt ?? this.#now().toISOString() };
    this.#items.push(stored);
    return strip(stored);
  }

  /** Every item of every memory and scope, for tests. */
  all(): (MemoryItem & { memory: string })[] {
    return this.#items.map((item) => ({ ...item, scope: { ...item.scope } }));
  }

  async recall(request: MemoryRequest & { query: string; limit: number }): Promise<MemoryItem[]> {
    const now = this.#now().getTime();
    const live = this.#of(request).filter((item) => !expired(item, request.retentionMs, now));
    return rank(request.query, live, (item) => item.text, request.limit).map(({ item, score }) => ({ ...strip(item), score }));
  }

  async remember(request: MemoryRequest & { text: string }): Promise<MemoryItem> {
    return this.seed(request.memory, { text: request.text, scope: request.scope });
  }

  async list(request: MemoryRequest): Promise<MemoryItem[]> {
    return this.#of(request).map(strip);
  }

  async forget(request: MemoryRequest & { ids?: string[] }): Promise<number> {
    const doomed = new Set(this.#of(request).filter((item) => request.ids === undefined || request.ids.includes(item.id)));
    for (let i = this.#items.length - 1; i >= 0; i--) if (doomed.has(this.#items[i]!)) this.#items.splice(i, 1);
    return doomed.size;
  }

  #of(request: MemoryRequest): (MemoryItem & { memory: string })[] {
    return this.#items.filter((item) => item.memory === request.memory && sameScope(item.scope, request.scope));
  }

  #now(): Date {
    return this.#options.now?.() ?? new Date();
  }
}

function strip(item: MemoryItem & { memory: string }): MemoryItem {
  return { id: item.id, text: item.text, createdAt: item.createdAt, scope: { ...item.scope } };
}

/** One stored line: an item and the scope that owns it. */
interface Row {
  id: string;
  text: string;
  createdAt: string;
  scope?: ScopeKey;
}

/**
 * A file name for a memory name or scope id that no two values share, even on a case-insensitive
 * file system: percent-encoded as `encodeURIComponent` does, with every upper-case letter
 * percent-encoded too, so `UserA` (`%55ser%41`) and `usera` never fold onto the same file.
 */
export function fileName(value: string): string {
  return encodeURIComponent(value).replace(/%[0-9A-F]{2}|[A-Z]/g, (match) => (match.length === 3 ? match : `%${match.charCodeAt(0).toString(16).toUpperCase()}`));
}

/**
 * Keeps each memory's items for one scope id in a JSON Lines file,
 * `<dir>/<memory>/<scope>/<id>.jsonl`, ranked lexically. The memory name and the id are encoded
 * with {@link fileName}, so no two scope ids share a file even where the file system ignores case.
 * Each line is `{"id","text","createdAt","scope":{"scope","id"}}`: the owning scope is stored with
 * the item and checked on every read, so a line of any other scope (or none) is never returned,
 * and `forget` deletes only the requested scope's lines. Every rewrite (`forget`, and `remember`
 * dropping items past the memory's retention before it appends) holds `<file>.lock`, so a
 * concurrent write can never bring back what was just forgotten.
 */
export class FileMemoryProvider implements MemoryProvider {
  readonly dir: string;
  readonly #options: MemoryProviderOptions;
  readonly extract?: MemoryProvider['extract'];

  constructor(dir: string, options: MemoryProviderOptions = {}) {
    this.dir = dir;
    this.#options = options;
    const extract = options.extract;
    if (extract) this.extract = async (request) => [...(await extract(request.input, request.response))];
  }

  async recall(request: MemoryRequest & { query: string; limit: number }): Promise<MemoryItem[]> {
    const now = this.#now().getTime();
    const live = (await this.list(request)).filter((item) => !expired(item, request.retentionMs, now));
    return rank(request.query, live, (item) => item.text, request.limit).map(({ item, score }) => ({ ...item, score }));
  }

  async remember(request: MemoryRequest & { text: string }): Promise<MemoryItem> {
    const item: MemoryItem = { id: randomUUID(), text: request.text, createdAt: this.#now().toISOString(), scope: { ...request.scope } };
    const file = this.#file(request);
    await mkdir(dirname(file), { recursive: true });
    await withLock(file, async () => {
      if (request.retentionMs !== undefined) {
        const now = this.#now().getTime();
        const rows = await this.#rows(file);
        const stale = (row: Row) => owned(row, request.scope) && expired(row, request.retentionMs, now);
        if (rows.some(stale)) await this.#write(file, rows.filter((row) => !stale(row)));
      }
      await appendFile(file, line(item));
    });
    return item;
  }

  async list(request: MemoryRequest): Promise<MemoryItem[]> {
    return (await this.#rows(this.#file(request))).filter((row) => owned(row, request.scope)).map((row) => ({ id: row.id, text: row.text, createdAt: row.createdAt, scope: { ...request.scope } }));
  }

  async forget(request: MemoryRequest & { ids?: string[] }): Promise<number> {
    const file = this.#file(request);
    await mkdir(dirname(file), { recursive: true });
    return withLock(file, async () => {
      const rows = await this.#rows(file);
      const keep = rows.filter((row) => !owned(row, request.scope) || (request.ids !== undefined && !request.ids.includes(row.id)));
      if (keep.length !== rows.length) await this.#write(file, keep);
      return rows.length - keep.length;
    });
  }

  #file(request: MemoryRequest): string {
    return join(this.dir, fileName(request.memory), request.scope.scope, `${fileName(request.scope.id)}.jsonl`);
  }

  async #rows(file: string): Promise<Row[]> {
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    return text
      .split('\n')
      .filter((row) => row.trim() !== '')
      .map((row) => JSON.parse(row) as Row);
  }

  async #write(file: string, rows: Row[]): Promise<void> {
    const temp = `${file}.${randomUUID()}.tmp`;
    await writeFile(temp, rows.map(line).join(''));
    await rename(temp, file);
  }

  #now(): Date {
    return this.#options.now?.() ?? new Date();
  }
}

const owned = (row: Row, scope: ScopeKey) => row.scope !== undefined && sameScope(row.scope, scope);
const line = (row: Row) => `${JSON.stringify({ id: row.id, text: row.text, createdAt: row.createdAt, scope: row.scope })}\n`;

/** A live knowledge store held in process memory, by source name: for tests, examples and the conformance suite. */
export class InMemoryKnowledgeProvider implements KnowledgeProvider {
  readonly #documents = new Map<string, KnowledgeDocument[]>();

  constructor(documents: Record<string, KnowledgeDocument[]> = {}) {
    for (const [source, docs] of Object.entries(documents)) this.add(source, docs);
  }

  /** Add documents to a source (the knowledge entry's name). */
  add(source: string, documents: KnowledgeDocument[]): void {
    this.#documents.set(source, [...(this.#documents.get(source) ?? []), ...documents]);
  }

  async search(request: { source: string; query: string; limit: number }): Promise<KnowledgeHit[]> {
    const all = (this.#documents.get(request.source) ?? []).flatMap(passages);
    return rank(request.query, all, (p) => p.text, request.limit).map(({ item, score }) => ({ ...item, score }));
  }
}
