import { nestedPatternSites } from './crew.ts';
import type { Diagnostic } from './diagnostics.ts';
import { extensionReferenceSites } from './extension-manifest.ts';
import { evalsSites, isObject, referenceSites } from './locations.ts';
import { parseReference, REGISTRY_KINDS, type Reference, type RegistryKind } from './reference.ts';
import { resolveReference, ResolveError, type Resolved, type ResolveContext } from './resolver.ts';

/** One resolved reference in a lock file. */
export interface LockEntry {
  kind: RegistryKind | 'file';
  /** Exact version, for registry references. */
  version?: string;
  url: string;
  integrity: string;
}

/** The specs a lock file can belong to. `evals/v1` is the eval lock (`<base>.evals.lock`) of a file's `evals` suites. */
export type LockSpec = 'agent/v1' | 'crew/v1' | 'crew/v2' | 'evals/v1';

/** A live knowledge store: searched through a provider, so nothing about it can be locked. */
export interface LiveEntry {
  kind: 'knowledge';
  provider: string;
}

/** The contents of a lock file (config.lock for config.yaml, crew.lock for crew.yaml), keyed by each reference exactly as written. */
export interface Lock {
  lockVersion: 1;
  spec: LockSpec;
  references: Record<string, LockEntry>;
  /** Knowledge sources that are live stores, by name: recorded so a reader sees they are not locked. Absent when there are none. */
  live?: Record<string, LiveEntry>;
}

export interface PinOptions {
  /** Also hold `file:` references to the lock's hash (validation does; re-locking does not). */
  pinFiles?: boolean;
}

/**
 * Resolve a reference honouring a lock: a registry reference resolves at the locked
 * exact version and must hash to the locked integrity. A `#sha256-` pin is always checked.
 */
export async function resolvePinned(
  ref: Reference,
  context: ResolveContext,
  lock: Lock | undefined,
  options: PinOptions = {},
): Promise<Resolved> {
  const entry = lock && Object.hasOwn(lock.references, ref.raw) ? lock.references[ref.raw] : undefined;
  let resolved: Resolved;
  if (entry && ref.scheme === 'registry' && entry.version !== undefined) {
    resolved = await resolveReference({ ...ref, version: entry.version }, context);
  } else {
    resolved = await resolveReference(ref, context);
  }
  if (entry && (ref.scheme === 'registry' || options.pinFiles) && entry.integrity !== resolved.integrity) {
    throw new ResolveError(
      'integrity-mismatch',
      `${ref.raw} no longer matches the lock file (locked ${entry.integrity}, got ${resolved.integrity}); run crewcompose lock`,
    );
  }
  if (ref.scheme === 'registry' && ref.integrity !== undefined && ref.integrity !== resolved.integrity) {
    throw new ResolveError('integrity-mismatch', `${ref.raw} is pinned to ${ref.integrity} but resolves to ${resolved.integrity}`);
  }
  return resolved;
}

export interface CreateLockOptions extends ResolveContext {
  /** The existing lock. Its registry versions are kept unless `update` is set. */
  previous?: Lock | undefined;
  /** Re-resolve registry references to the newest matching versions. */
  update?: boolean;
  /** Lock the file's eval suites (`evals`) instead of its parts: the eval lock, `<base>.evals.lock`. */
  evals?: boolean;
}

export interface LockResult {
  lock: Lock;
  diagnostics: Diagnostic[];
}

/** Resolve every reference in an agent or crew document into a lock. */
export async function createLock(doc: unknown, options: CreateLockOptions): Promise<LockResult> {
  const references: Record<string, LockEntry> = {};
  const diagnostics: Diagnostic[] = [];
  const previous = options.update ? undefined : options.previous;
  const sites = options.evals
    ? evalsSites(doc)
    : [
        ...referenceSites(doc),
        ...(await nestedPatternSites(doc, { ...options, lock: previous })),
        ...(await extensionReferenceSites(doc, options, previous)),
      ];
  for (const site of sites) {
    if (typeof site.raw !== 'string' || Object.hasOwn(references, site.raw)) continue;
    const parsed = parseReference(site.raw, site.options);
    if (!parsed.ok) {
      diagnostics.push({ code: parsed.code, pointer: site.pointer, message: parsed.message });
      continue;
    }
    try {
      const resolved = await resolvePinned(parsed.ref, options, previous);
      references[site.raw] = {
        kind: parsed.ref.scheme === 'file' ? 'file' : parsed.ref.kind,
        ...(resolved.version !== undefined ? { version: resolved.version } : {}),
        url: resolved.url,
        integrity: resolved.integrity,
      };
    } catch (error) {
      if (!(error instanceof ResolveError)) throw error;
      const code = error.code === 'integrity-mismatch' || error.code === 'file-escape' ? error.code : 'reference-unresolved';
      diagnostics.push({ code, pointer: site.pointer, message: error.message });
    }
  }
  const spec: LockSpec = options.evals ? 'evals/v1' : isObject(doc) && (doc.spec === 'crew/v1' || doc.spec === 'crew/v2') ? doc.spec : 'agent/v1';
  const lock: Lock = { lockVersion: 1, spec, references };
  const live = liveSources(doc);
  if (Object.keys(live).length > 0) lock.live = live;
  return { lock, diagnostics };
}

/** An agent's knowledge sources that are live stores (`provider:`), which the lock records as live. */
function liveSources(doc: unknown): Record<string, LiveEntry> {
  const live: Record<string, LiveEntry> = {};
  if (!isObject(doc) || doc.spec !== 'agent/v1' || !isObject(doc.knowledge)) return live;
  for (const [name, source] of Object.entries(doc.knowledge)) {
    if (isObject(source) && typeof source.provider === 'string') live[name] = { kind: 'knowledge', provider: source.provider };
  }
  return live;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isObject(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  }
  return value;
}

/** Deterministic lock file text: JSON with sorted keys, two-space indent and a final newline. */
export function serializeLock(lock: Lock): string {
  return `${JSON.stringify(canonical(lock), null, 2)}\n`;
}

/** Parse lock file text. Throws on anything that is not a lockVersion 1 lock. */
export function parseLock(text: string): Lock {
  const value: unknown = JSON.parse(text);
  if (!isObject(value) || value.lockVersion !== 1 || !['agent/v1', 'crew/v1', 'crew/v2', 'evals/v1'].includes(value.spec as string) || !isObject(value.references)) {
    throw new Error('not an agent/v1, crew/v1, crew/v2 or evals/v1 lockVersion 1 lock file');
  }
  const kinds: readonly string[] = [...REGISTRY_KINDS, 'file'];
  for (const [ref, entry] of Object.entries(value.references)) {
    if (
      !isObject(entry) ||
      typeof entry.kind !== 'string' ||
      !kinds.includes(entry.kind) ||
      typeof entry.url !== 'string' ||
      typeof entry.integrity !== 'string' ||
      !/^sha256-[0-9a-f]{64}$/.test(entry.integrity) ||
      (entry.version !== undefined && typeof entry.version !== 'string')
    ) {
      throw new Error(`lock entry for ${ref} is malformed`);
    }
  }
  if (value.live !== undefined) {
    if (!isObject(value.live)) throw new Error('lock live entries are malformed');
    for (const [name, entry] of Object.entries(value.live)) {
      if (!isObject(entry) || entry.kind !== 'knowledge' || typeof entry.provider !== 'string') throw new Error(`lock live entry for ${name} is malformed`);
    }
  }
  return value as unknown as Lock;
}
