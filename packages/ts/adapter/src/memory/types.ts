import type { KnowledgeDocument, MemoryScope } from '../types.ts';

/** Who a session runs for. The runtime binds `user`, `tenant` and `crew` memories to these ids; agent files never carry them. */
export interface Identity {
  user?: string;
  tenant?: string;
  /** The crew run (crew/v1) or workflow instance (crew/v2) a member's session belongs to. The crew runtime sets it. */
  crew?: string;
}

/** The identity one memory is bound to in one session: its scope and the id that scope resolves to. */
export interface ScopeKey {
  scope: MemoryScope;
  id: string;
}

/** One remembered fact. */
export interface MemoryItem {
  id: string;
  text: string;
  /** ISO 8601 time it was stored; retention is counted from it. */
  createdAt: string;
  /** The scope it was stored under. A provider must only return items of the scope it was asked for. */
  scope: ScopeKey;
  /** Relevance to the query, higher is better, when the provider ranks. */
  score?: number;
}

/** What every memory provider call names: which memory, whose, and the memory's settings. */
export interface MemoryRequest {
  /** The memory's name in the agent file. Providers keep each memory (and each scope id) apart. */
  memory: string;
  agent: string;
  scope: ScopeKey;
  /** The memory's `with:`, secrets filled. */
  config: Record<string, unknown>;
  /** The memory's `retention`, in milliseconds. A provider SHOULD delete items older than this. */
  retentionMs?: number;
}

/**
 * A memory provider: a host binding, registered by name, like a handler (mem0, Docket, a
 * database, a file). The runtime applies scope, retention and guards around every call.
 */
export interface MemoryProvider {
  /** The items most relevant to `query`, at most `limit`, from `request.scope` only. */
  recall(request: MemoryRequest & { query: string; limit: number }): Promise<MemoryItem[]>;
  /** Store one fact and return it as stored. */
  remember(request: MemoryRequest & { text: string }): Promise<MemoryItem>;
  /** Every item of `request.scope`, oldest first: how a user inspects what an agent remembers about them. */
  list(request: MemoryRequest): Promise<MemoryItem[]>;
  /** Delete the given items, or every item of `request.scope` ("forget me"). Returns how many were deleted. */
  forget(request: MemoryRequest & { ids?: string[] }): Promise<number>;
  /**
   * For `write: auto`: the facts worth keeping from a finished turn. Each one still passes
   * `before_memory_write` on its own. A provider without it cannot back `write: auto`.
   */
  extract?: ((request: MemoryRequest & { input: string; response: string }) => Promise<string[]>) | undefined;
}

/** One search result from a knowledge source. */
export interface KnowledgeHit {
  /** Stable within the source, e.g. `policies/refunds.md#2`. */
  id: string;
  text: string;
  /** Where it came from: a document path for a part, whatever the provider reports for a live store. */
  source: string;
  score?: number;
}

/** A live knowledge store, registered by name like a handler. */
export interface KnowledgeProvider {
  search(request: { source: string; agent: string; query: string; limit: number; config: Record<string, unknown> }): Promise<KnowledgeHit[]>;
}

/** A searchable index over one knowledge part's documents. */
export interface KnowledgeIndex {
  search(query: string, limit: number): KnowledgeHit[] | Promise<KnowledgeHit[]>;
}

/**
 * Builds the index for a knowledge part. The same part hash gives the same documents, so an
 * indexer may cache by `integrity`. The default ({@link lexicalIndexer}) ranks paragraphs by
 * the query words they contain; a host can plug in embeddings instead.
 */
export type KnowledgeIndexer = (part: { name: string; ref: string; integrity: string; documents: KnowledgeDocument[] }) => KnowledgeIndex | Promise<KnowledgeIndex>;
