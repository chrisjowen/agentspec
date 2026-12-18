import type { BoundTool } from '../adapter.ts';
import { fillDeep, type SecretResolver } from '../bindings.ts';
import { BindingError, MemoryScopeError } from '../errors.ts';
import type { HandlerRegistry } from '../handlers.ts';
import type { EnvironmentResolver, Needs } from '../preflight.ts';
import type { Policy } from '../policy.ts';
import { textTool } from '../tools.ts';
import type { KnowledgeSpec, MemorySpec, ResolvedAgent } from '../types.ts';
import { lexicalIndexer } from './lexical.ts';
import type { Identity, KnowledgeHit, KnowledgeIndex, KnowledgeIndexer, MemoryItem, MemoryProvider, MemoryRequest, ScopeKey } from './types.ts';

/** Check every memory and knowledge provider the agent names is registered and can do what the agent asks of it. */
export function checkProviders(agent: ResolvedAgent, handlers: HandlerRegistry): void {
  for (const memory of agent.memory) {
    const provider = handlers.getMemory(memory.provider);
    if (!provider) throw new BindingError(`no memory provider "${memory.provider}" is registered (memory "${memory.name}")`);
    if (memory.write === 'auto' && !provider.extract) {
      throw new BindingError(`memory "${memory.name}" has write: auto, but provider "${memory.provider}" cannot extract facts from a turn`);
    }
  }
  for (const source of agent.knowledge) {
    if (source.kind === 'live' && !handlers.getKnowledge(source.provider)) {
      throw new BindingError(`no knowledge provider "${source.provider}" is registered (knowledge "${source.name}")`);
    }
  }
}

/** Index every knowledge part of the agent once, by source name. */
export async function indexKnowledge(agent: ResolvedAgent, indexer: KnowledgeIndexer = lexicalIndexer): Promise<Map<string, KnowledgeIndex>> {
  const indexes = new Map<string, KnowledgeIndex>();
  for (const source of agent.knowledge) {
    if (source.kind === 'part') indexes.set(source.name, await indexer({ name: source.name, ref: source.ref, integrity: source.integrity, documents: source.documents }));
  }
  return indexes;
}

/** The identity a memory's scope binds to in a session. A scope whose identity the runtime was not given is refused. */
export function scopeKey(memory: MemorySpec, identity: Identity, agent: string, sessionId: string): ScopeKey {
  const id = { user: identity.user, tenant: identity.tenant, crew: identity.crew, agent, session: sessionId }[memory.scope];
  if (id === undefined || id === '') {
    throw new MemoryScopeError(memory.name, `scope "${memory.scope}" needs the session's ${memory.scope} identity, and none was given`);
  }
  return { scope: memory.scope, id };
}

/** Check every item a provider returned truly belongs to the scope it was asked for; a provider bug must not leak another scope's items. */
export function checkMemoryScope(memoryName: string, providerName: string, scope: ScopeKey, items: MemoryItem[]): void {
  for (const item of items) {
    if (item.scope?.scope !== scope.scope || item.scope.id !== scope.id) {
      throw new MemoryScopeError(memoryName, `provider "${providerName}" returned an item from outside the requested ${scope.scope} scope`);
    }
  }
}

/**
 * What a recall may deliver of the items a provider returned for `request`: each checked to belong
 * to the requested scope ({@link checkMemoryScope}), and none older than the memory's retention by
 * `now`. Session recall and the administrative `memories()` both use it, so an expired item is
 * never shown either way.
 */
export function recallable(memoryName: string, providerName: string, request: MemoryRequest, items: MemoryItem[], now: Date): MemoryItem[] {
  checkMemoryScope(memoryName, providerName, request.scope, items);
  const at = now.getTime();
  return items.filter((item) => request.retentionMs === undefined || at - Date.parse(item.createdAt) <= request.retentionMs);
}

export interface SourcesContext {
  agent: ResolvedAgent;
  handlers: HandlerRegistry;
  indexes: Map<string, KnowledgeIndex>;
  identity: Identity;
  sessionId: string;
  policy: Policy;
  secrets: SecretResolver;
  /** Fills `${env:NAME}` placeholders in a memory or knowledge source's `with:`. Default: never resolved, only a declared default applies. */
  environment?: EnvironmentResolver;
  /** The clock retention is checked against. Default: the wall clock. */
  now?: () => Date;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; reason: string };

/**
 * One session's memories and knowledge sources: the tools they generate, recall into a turn,
 * and writes. Every write passes `before_memory_write` and every recall `after_recall`; items
 * are only ever read from the session's own scope, and never past their retention.
 */
export class SessionSources {
  readonly #ctx: SourcesContext;
  readonly #scopes = new Map<string, ScopeKey>();
  readonly #now: () => Date;
  /** Ids of memories written since the last {@link drainWrites}. */
  #written: string[] = [];
  /** `write: auto` facts a guard refused, by memory, as notice lines for the next turn's input. */
  #refused = new Map<string, string[]>();

  constructor(ctx: SourcesContext) {
    this.#ctx = ctx;
    this.#now = ctx.now ?? (() => new Date());
    for (const memory of ctx.agent.memory) this.#scopes.set(memory.name, scopeKey(memory, ctx.identity, ctx.agent.name, ctx.sessionId));
  }

  /** `recall_<name>`, `remember_<name>` and `search_<name>`, as the agent's blocks ask for them. */
  tools(): BoundTool[] {
    const tools: BoundTool[] = [];
    const query = (what: string, topK: number) => ({
      type: 'object',
      properties: { query: { type: 'string', description: `What to look for in ${what}.` }, limit: { type: 'integer', minimum: 1, maximum: topK } },
      required: ['query'],
    });
    for (const memory of this.#ctx.agent.memory) {
      const about = memory.description ?? `the "${memory.name}" memory`;
      if (memory.read === 'tool') {
        tools.push(textTool({
          name: `recall_${memory.name}`,
          description: `Recall facts remembered in ${about}.`,
          parameters: query(about, memory.topK),
          kind: 'function',
          invoke: async (args) => {
            const result = await this.recall(memory, String(args.query ?? ''), limitOf(args.limit, memory.topK));
            return result.ok ? listing(result.value.map((item) => item.text), 'Nothing recalled.') : `Recall withheld: ${result.reason}`;
          },
        }));
      }
      if (memory.write === 'tool') {
        tools.push(textTool({
          name: `remember_${memory.name}`,
          description: `Remember one fact in ${about} for later sessions.`,
          parameters: { type: 'object', properties: { text: { type: 'string', description: 'The fact, in one sentence.' } }, required: ['text'] },
          kind: 'function',
          invoke: async (args) => {
            const result = await this.remember(memory, String(args.text ?? ''));
            return result.ok ? 'Remembered.' : `Memory write denied: ${result.reason}`;
          },
        }));
      }
    }
    for (const source of this.#ctx.agent.knowledge) {
      if (source.search !== 'tool') continue;
      const about = source.description ?? `the "${source.name}" knowledge source`;
      tools.push(textTool({
        name: `search_${source.name}`,
        description: `Search ${about}.`,
        parameters: query(about, source.topK),
        kind: 'function',
        invoke: async (args) => {
          const result = await this.search(source, String(args.query ?? ''), limitOf(args.limit, source.topK));
          return result.ok ? listing(result.value.map(hitLine), 'Nothing found.') : `Search results withheld: ${result.reason}`;
        },
      }));
    }
    return tools;
  }

  /** Whether any memory or knowledge source recalls into turns (`read: auto`, `search: auto`). */
  get recallsAutomatically(): boolean {
    return this.#ctx.agent.memory.some((m) => m.read === 'auto') || this.#ctx.agent.knowledge.some((k) => k.search === 'auto');
  }

  /**
   * What goes ahead of the turn's text input (empty when nothing does): what `read: auto`
   * memories and `search: auto` sources recall for the text, memories then knowledge in written
   * order, each in a section naming its source. Recalled text never joins the system prompt.
   * Ahead of those, once, a `<memory-write-denied>` section per memory for each `write: auto`
   * fact a guard refused since the last turn, so the model is told it was not stored.
   */
  async preamble(input: string): Promise<string> {
    const sections = [...this.#refused].map(([name, lines]) => `<memory-write-denied source="memory:${name}">\n${lines.join('\n')}\n</memory-write-denied>`);
    this.#refused = new Map();
    for (const memory of this.#ctx.agent.memory) {
      if (memory.read !== 'auto') continue;
      const result = await this.recall(memory, input, memory.topK);
      if (result.ok && result.value.length > 0) sections.push(section(`memory:${memory.name}`, result.value.map((item) => `- ${item.text}`)));
    }
    for (const source of this.#ctx.agent.knowledge) {
      if (source.search !== 'auto') continue;
      const result = await this.search(source, input, source.topK);
      if (result.ok && result.value.length > 0) sections.push(section(`knowledge:${source.name}`, result.value.map((hit) => `- ${hitLine(hit)}`)));
    }
    return sections.join('\n');
  }

  /**
   * `write: auto`: ask each such memory's provider for the facts worth keeping, and write each one
   * through the guards. A refused fact is not stored; the model is told with the next turn's input.
   */
  async extract(input: string, response: string): Promise<void> {
    for (const memory of this.#ctx.agent.memory) {
      if (memory.write !== 'auto') continue;
      const provider = this.#provider(memory);
      for (const text of await provider.extract!({ ...this.#request(memory), input, response })) {
        const result = await this.remember(memory, text);
        if (!result.ok) this.#refused.set(memory.name, [...(this.#refused.get(memory.name) ?? []), `- ${text}: ${result.reason}`]);
      }
    }
  }

  /** Recall from one memory: its own scope only, within its retention, through `after_recall`. */
  async recall(memory: MemorySpec, query: string, limit: number): Promise<Outcome<MemoryItem[]>> {
    const request = this.#request(memory);
    limit = Math.max(0, limit);
    const items = await this.#provider(memory).recall({ ...request, query, limit });
    const kept = recallable(memory.name, memory.provider, request, items, this.#now()).slice(0, limit);
    const decision = await this.#ctx.policy.evaluate('after_recall', { query, items: kept.map((item) => item.text), scope: request.scope.scope }, { memory: memory.name });
    return decision.verdict === 'allow' ? { ok: true, value: kept } : { ok: false, reason: decision.reason ?? 'denied' };
  }

  /** Write one fact through `before_memory_write`; a denied fact is not stored. */
  async remember(memory: MemorySpec, text: string): Promise<Outcome<MemoryItem>> {
    const request = this.#request(memory);
    const decision = await this.#ctx.policy.evaluate('before_memory_write', { text, scope: request.scope.scope }, { memory: memory.name });
    if (decision.verdict === 'deny') return { ok: false, reason: decision.reason ?? 'denied' };
    const item = await this.#provider(memory).remember({ ...request, text });
    this.#written.push(item.id);
    return { ok: true, value: item };
  }

  /** Search one knowledge source through `after_recall`. */
  async search(source: KnowledgeSpec, query: string, limit: number): Promise<Outcome<KnowledgeHit[]>> {
    limit = Math.max(0, limit);
    const hits =
      source.kind === 'part'
        ? await this.#ctx.indexes.get(source.name)!.search(query, limit)
        : await this.#ctx.handlers.getKnowledge(source.provider)!.search({
            source: source.name,
            agent: this.#ctx.agent.name,
            query,
            limit,
            config: fillDeep(source.with, this.#needs(), `knowledge "${source.name}"`, this.#ctx.agent.environment),
          });
    const kept = hits.slice(0, limit);
    const decision = await this.#ctx.policy.evaluate('after_recall', { query, items: kept.map((hit) => hit.text), live: source.kind === 'live' }, { knowledge: source.name });
    return decision.verdict === 'allow' ? { ok: true, value: kept } : { ok: false, reason: decision.reason ?? 'denied' };
  }

  /** The memory ids written since the last call. */
  drainWrites(): string[] {
    const written = this.#written;
    this.#written = [];
    return written;
  }

  #provider(memory: MemorySpec): MemoryProvider {
    return this.#ctx.handlers.getMemory(memory.provider)!;
  }

  #needs(): Pick<Needs, 'secrets'> & Partial<Needs> {
    return { secrets: this.#ctx.secrets, ...(this.#ctx.environment ? { environment: this.#ctx.environment } : {}) };
  }

  #request(memory: MemorySpec): MemoryRequest {
    const request: MemoryRequest = {
      memory: memory.name,
      agent: this.#ctx.agent.name,
      scope: this.#scopes.get(memory.name)!,
      config: fillDeep(memory.with, this.#needs(), `memory "${memory.name}"`, this.#ctx.agent.environment),
    };
    if (memory.retentionMs !== undefined) request.retentionMs = memory.retentionMs;
    return request;
  }
}

function limitOf(value: unknown, topK: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? Math.min(value, topK) : topK;
}

function listing(lines: string[], empty: string): string {
  return lines.length === 0 ? empty : lines.map((line) => `- ${line}`).join('\n');
}

const hitLine = (hit: KnowledgeHit) => `[${hit.source}] ${hit.text}`;

function section(source: string, lines: string[]): string {
  return `<recalled source="${source}">\n${lines.join('\n')}\n</recalled>`;
}
