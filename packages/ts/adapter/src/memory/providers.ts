import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { KnowledgeDocument } from '../types.ts';
import { passages, rank } from './lexical.ts';
import type { KnowledgeHit, KnowledgeProvider, MemoryItem, MemoryProvider, MemoryRequest, ScopeKey } from './types.ts';

const sameScope = (a: ScopeKey, b: ScopeKey) => a.scope === b.scope && a.id === b.id;
const expired = (item: MemoryItem, retentionMs: number | undefined, now: number) => retentionMs !== undefined && now - Date.parse(item.createdAt) > retentionMs;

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

/**
 * Keeps each memory's items for one scope id in a JSON Lines file,
 * `<dir>/<memory>/<scope>/<id>.jsonl` (the id percent-encoded), ranked lexically. Items past
 * the memory's retention are dropped whenever the file is written.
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
    const live = (await this.#read(request)).filter((item) => !expired(item, request.retentionMs, now));
    return rank(request.query, live, (item) => item.text, request.limit).map(({ item, score }) => ({ ...item, score }));
  }

  async remember(request: MemoryRequest & { text: string }): Promise<MemoryItem> {
    const item: MemoryItem = { id: randomUUID(), text: request.text, createdAt: this.#now().toISOString(), scope: { ...request.scope } };
    const file = this.#file(request);
    await mkdir(dirname(file), { recursive: true });
    if (request.retentionMs !== undefined) {
      const now = this.#now().getTime();
      const items = await this.#read(request);
      if (items.some((old) => expired(old, request.retentionMs, now))) await this.#write(request, items.filter((old) => !expired(old, request.retentionMs, now)));
    }
    await appendFile(file, `${JSON.stringify({ id: item.id, text: item.text, createdAt: item.createdAt })}\n`);
    return item;
  }

  async list(request: MemoryRequest): Promise<MemoryItem[]> {
    return this.#read(request);
  }

  async forget(request: MemoryRequest & { ids?: string[] }): Promise<number> {
    const items = await this.#read(request);
    const keep = request.ids === undefined ? [] : items.filter((item) => !request.ids!.includes(item.id));
    if (keep.length !== items.length) await this.#write(request, keep);
    return items.length - keep.length;
  }

  #file(request: MemoryRequest): string {
    return join(this.dir, encodeURIComponent(request.memory), request.scope.scope, `${encodeURIComponent(request.scope.id)}.jsonl`);
  }

  async #read(request: MemoryRequest): Promise<MemoryItem[]> {
    let text: string;
    try {
      text = await readFile(this.#file(request), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    return text
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => ({ ...(JSON.parse(line) as Omit<MemoryItem, 'scope'>), scope: { ...request.scope } }));
  }

  async #write(request: MemoryRequest, items: MemoryItem[]): Promise<void> {
    const file = this.#file(request);
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, items.map((item) => `${JSON.stringify({ id: item.id, text: item.text, createdAt: item.createdAt })}\n`).join(''));
    await rename(temp, file);
  }

  #now(): Date {
    return this.#options.now?.() ?? new Date();
  }
}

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
