import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ContainmentError, integrityOf, readContent, type Content } from './content.ts';
import {
  canonicalReference,
  selectVersion,
  type FileReference,
  type Reference,
  type RegistryReference,
} from './reference.ts';

/** A reference resolved to concrete content. */
export interface Resolved {
  /** Exact version, for registry references. */
  version?: string;
  /** Where the content came from. */
  url: string;
  content: Content;
  /** `sha256-<hex>` of `content`. */
  integrity: string;
}

export type ResolveErrorCode =
  | 'not-found'
  | 'file-escape'
  | 'no-registry'
  | 'no-default-registry'
  | 'no-base-dir'
  | 'integrity-mismatch'
  | 'unknown-registry'
  | 'registry-error';

export class ResolveError extends Error {
  readonly code: ResolveErrorCode;
  constructor(code: ResolveErrorCode, message: string) {
    super(message);
    this.name = 'ResolveError';
    this.code = code;
  }
}

/**
 * Resolves registry references. Implement this to plug in a real registry;
 * `HttpRegistry` reaches a remote one, `RegistryChain` routes registry names to resolvers,
 * and `DirectoryRegistry` and `MemoryRegistry` are the stub implementations shipped here.
 */
export interface RegistryResolver {
  resolve(ref: RegistryReference): Promise<Resolved>;
}

/** Resolves `file:` references inside one directory (the config's directory). */
export class FileResolver {
  readonly baseDir: string;
  constructor(baseDir: string) {
    this.baseDir = resolve(baseDir);
  }

  async resolve(ref: FileReference): Promise<Resolved> {
    let content: Content;
    try {
      content = await readContent(this.baseDir, join(this.baseDir, ref.path));
    } catch (error) {
      if (error instanceof ContainmentError) {
        throw new ResolveError('file-escape', `${ref.raw} resolves outside the config's directory`);
      }
      if (isNotFound(error)) throw new ResolveError('not-found', `${ref.raw} does not exist`);
      throw error;
    }
    return { url: `file:${ref.path}`, content, integrity: integrityOf(content) };
  }
}

function isNotFound(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export interface RegistryOptions {
  /** Registry used for bare references such as `persona@1`. */
  defaultRegistry?: string;
}

/** The registry a reference resolves against: its own, or the default for a bare reference. */
export function registryOf(ref: RegistryReference, options: RegistryOptions): string {
  const registry = ref.registry ?? options.defaultRegistry;
  if (registry === undefined) {
    throw new ResolveError('no-default-registry', `${ref.raw} is a bare reference but no default registry is configured`);
  }
  return registry;
}

/**
 * Stub registry backed by a directory: `<root>/<kind>/<registry>/<name>/<version>/`.
 * Each version directory is the part's content.
 */
export class DirectoryRegistry implements RegistryResolver {
  readonly root: string;
  readonly options: RegistryOptions;
  constructor(root: string, options: RegistryOptions = {}) {
    this.root = resolve(root);
    this.options = options;
  }

  async resolve(ref: RegistryReference): Promise<Resolved> {
    const registry = registryOf(ref, this.options);
    const partDir = join(this.root, ref.kind, registry, ref.name);
    let versions: string[];
    try {
      versions = (await readdir(partDir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch (error) {
      if (isNotFound(error)) throw new ResolveError('not-found', `${ref.raw}: no ${ref.kind}://${registry}/${ref.name} in the registry`);
      throw error;
    }
    const version = selectVersion(versions, ref.version);
    if (version === undefined) {
      throw new ResolveError('not-found', `${ref.raw}: no version matching ${ref.version ?? 'any release'} (available: ${versions.join(', ') || 'none'})`);
    }
    const content = await readContent(this.root, join(partDir, version));
    return {
      version,
      url: canonicalReference(ref.kind, registry, ref.name, version),
      content,
      integrity: integrityOf(content),
    };
  }
}

/** One version of a part in a MemoryRegistry: a single file's text, or a map of path to text. */
export type MemoryPart = string | Record<string, string>;

/**
 * Stub registry held in memory, keyed by `<kind>://<registry>/<name>` then exact version.
 * Useful for tests and for embedding a fixed catalogue.
 */
export class MemoryRegistry implements RegistryResolver {
  readonly entries: Record<string, Record<string, MemoryPart>>;
  readonly options: RegistryOptions;
  constructor(entries: Record<string, Record<string, MemoryPart>>, options: RegistryOptions = {}) {
    this.entries = entries;
    this.options = options;
  }

  async resolve(ref: RegistryReference): Promise<Resolved> {
    const registry = registryOf(ref, this.options);
    const key = `${ref.kind}://${registry}/${ref.name}`;
    const versions = this.entries[key];
    if (!versions) throw new ResolveError('not-found', `${ref.raw}: no ${key} in the registry`);
    const version = selectVersion(Object.keys(versions), ref.version);
    if (version === undefined) {
      throw new ResolveError('not-found', `${ref.raw}: no version matching ${ref.version ?? 'any release'}`);
    }
    const part = versions[version]!;
    const encode = (text: string) => new TextEncoder().encode(text);
    const content: Content =
      typeof part === 'string'
        ? { type: 'file', data: encode(part) }
        : { type: 'tree', files: new Map(Object.entries(part).map(([p, text]) => [p, encode(text)])) };
    return {
      version,
      url: canonicalReference(ref.kind, registry, ref.name, version),
      content,
      integrity: integrityOf(content),
    };
  }
}

/** Where references resolve from. */
export interface ResolveContext {
  /** The config's directory; required for `file:` references. */
  baseDir?: string | undefined;
  registry?: RegistryResolver | undefined;
}

/** Resolve any reference: `file:` locally, everything else through the registry. */
export async function resolveReference(ref: Reference, context: ResolveContext): Promise<Resolved> {
  if (ref.scheme === 'file') {
    if (context.baseDir === undefined) {
      throw new ResolveError('no-base-dir', `${ref.raw}: file: references need the config's directory`);
    }
    return new FileResolver(context.baseDir).resolve(ref);
  }
  if (!context.registry) throw new ResolveError('no-registry', `${ref.raw}: no registry is configured`);
  return context.registry.resolve(ref);
}
