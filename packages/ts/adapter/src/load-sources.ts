import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { schemaIssues, validateKnowledgeSchema } from 'crewcompose';
import { decode, fetchPart, isObject, partDocument, type ResolveState } from './load-parts.ts';
import type { KnowledgeDocument, KnowledgeSpec, MemoryScope, MemorySpec, SessionPolicy } from './types.ts';

type Json = Record<string, unknown>;

const DEFAULT_TOP_K = 5;

/** `30d` → 2592000000, `12h` → 43200000. */
export function parseRetention(value: string): number {
  const match = /^([1-9][0-9]*)(h|d)$/.exec(value);
  if (!match) return Number.NaN;
  return Number(match[1]) * (match[2] === 'd' ? 86_400_000 : 3_600_000);
}

/** The validated `memory:` block as {@link MemorySpec}s, defaults applied (`read: tool`, `write: none`, `top_k: 5`). */
export function resolveMemory(memory: unknown): MemorySpec[] {
  if (!isObject(memory)) return [];
  return Object.entries(memory).flatMap(([name, entry]) => {
    if (!isObject(entry)) return [];
    const spec: MemorySpec = {
      name,
      provider: String(entry.provider),
      scope: entry.scope as MemoryScope,
      read: (entry.read as MemorySpec['read'] | undefined) ?? 'tool',
      write: (entry.write as MemorySpec['write'] | undefined) ?? 'none',
      topK: typeof entry.top_k === 'number' ? entry.top_k : DEFAULT_TOP_K,
      with: isObject(entry.with) ? entry.with : {},
    };
    if (typeof entry.description === 'string') spec.description = entry.description;
    if (typeof entry.retention === 'string') {
      spec.retention = entry.retention;
      spec.retentionMs = parseRetention(entry.retention);
    }
    return [spec];
  });
}

/** The `session:` block. */
export function sessionPolicy(session: Json): SessionPolicy {
  const policy: SessionPolicy = { durable: session.durable === true };
  if (typeof session.retention === 'string') policy.retention = session.retention;
  return policy;
}

/** A `documents` glob as a regular expression over `/`-separated paths: `**` spans directories, `*` and `?` do not. */
export function documentGlob(glob: string): RegExp {
  let pattern = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === '*' && glob[i + 1] === '*') {
      const slash = glob[i + 2] === '/';
      pattern += slash ? '(?:.*/)?' : '.*';
      i += slash ? 2 : 1;
    } else if (ch === '*') pattern += '[^/]*';
    else if (ch === '?') pattern += '[^/]';
    else pattern += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${pattern}$`, 'u');
}

/**
 * Resolve the `knowledge:` block. A part's documents are its files that match the
 * `knowledge.yaml` manifest's `documents` globs, in path order; a single-file part is one document.
 */
export async function resolveKnowledge(state: ResolveState, knowledge: unknown): Promise<KnowledgeSpec[]> {
  if (!isObject(knowledge)) return [];
  const out: KnowledgeSpec[] = [];
  for (const [name, entry] of Object.entries(knowledge)) {
    if (!isObject(entry)) continue;
    const base = {
      name,
      search: (entry.search as KnowledgeSpec['search'] | undefined) ?? 'tool',
      topK: typeof entry.top_k === 'number' ? entry.top_k : DEFAULT_TOP_K,
      ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
    };
    if (typeof entry.provider === 'string') {
      out.push({ ...base, kind: 'live', provider: entry.provider, with: isObject(entry.with) ? entry.with : {} });
      continue;
    }
    const raw = String(entry.use);
    const pointer = `/knowledge/${name}/use`;
    const part = await fetchPart(state, raw, pointer, { kind: 'knowledge' });
    if (!part) continue;
    const { content } = part.resolved;
    let documents: KnowledgeDocument[];
    if (content.type === 'file') {
      const path = part.ref.scheme === 'file' ? basename(part.ref.path) : `${part.ref.name}.md`;
      documents = [{ path, text: decode(content.data) }];
    } else {
      const manifest = partDocument(state, content, 'knowledge.yaml', 'knowledge/v1', raw, pointer);
      if (!manifest) continue;
      if (!validateKnowledgeSchema(manifest)) {
        for (const issue of schemaIssues(validateKnowledgeSchema.errors)) {
          state.diagnostics.push({ code: 'schema', pointer, message: `${raw}: knowledge.yaml${issue.pointer}: ${issue.message}` });
        }
        continue;
      }
      const globs = (manifest.documents as string[]).map(documentGlob);
      documents = [...content.files.keys()]
        .filter((path) => path !== 'knowledge.yaml' && globs.some((glob) => glob.test(path)))
        .sort()
        .map((path) => ({ path, text: decode(content.files.get(path)!) }));
    }
    out.push({ ...base, kind: 'part', ref: raw, integrity: part.resolved.integrity, documents });
  }
  return out;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isObject(value)) return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  return value;
}

/**
 * The content hash of the agent file, from the very bytes that were parsed (never a second read,
 * which could see a newer file), or of a document's canonical JSON when it did not come from disk.
 */
export function agentHash(source: Uint8Array | undefined, doc: unknown): string {
  const bytes = source ?? Buffer.from(JSON.stringify(canonical(doc)));
  return `sha256-${createHash('sha256').update(bytes).digest('hex')}`;
}
