import type { KnowledgeDocument } from '../types.ts';
import type { KnowledgeHit, KnowledgeIndexer } from './types.ts';

/** The words of a text, for lexical matching: lower-cased runs of ASCII letters and digits. */
export function words(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

/** How many distinct words of `query` appear in `text`. */
export function overlap(query: string, text: string): number {
  const have = new Set(words(text));
  return [...new Set(words(query))].filter((w) => have.has(w)).length;
}

/**
 * The items that share at least one word with `query`, most shared words first, ties in their
 * given order, at most `limit`. A query with no words matches every item, in order.
 */
export function rank<T>(query: string, items: readonly T[], text: (item: T) => string, limit: number): { item: T; score: number }[] {
  const empty = words(query).length === 0;
  return items
    .map((item, index) => ({ item, index, score: empty ? 0 : overlap(query, text(item)) }))
    .filter((entry) => empty || entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map(({ item, score }) => ({ item, score }));
}

/** A document split into paragraphs (runs of non-blank lines), each a searchable passage `<path>#<n>`. */
export function passages(doc: KnowledgeDocument): KnowledgeHit[] {
  return doc.text
    .split(/\r?\n[ \t]*\r?\n/)
    .map((text) => text.trim())
    .filter((text) => text !== '')
    .map((text, i) => ({ id: `${doc.path}#${i + 1}`, text, source: doc.path }));
}

/** The reference indexer for knowledge parts: paragraphs ranked by the query words they contain. */
export const lexicalIndexer: KnowledgeIndexer = (part) => {
  const all = part.documents.flatMap(passages);
  return {
    search: (query, limit) => rank(query, all, (p) => p.text, limit).map(({ item, score }) => ({ ...item, score })),
  };
};
