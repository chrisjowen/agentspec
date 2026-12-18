import { integrityOf, type Content } from './content.ts';
import { canonicalReference, isExactVersion, selectVersion, type RegistryReference } from './reference.ts';
import { defaultCacheDir, RegistryCache } from './registry-cache.ts';
import { registryOf, ResolveError, type RegistryOptions, type RegistryResolver, type Resolved } from './resolver.ts';

/** Looks a secret up by name; `undefined` when it is not set. */
export type SecretResolver = (name: string) => string | undefined;

/** Secrets from the environment: `${secret:NAME}` is `$NAME`. */
export const envSecrets: SecretResolver = (name) => process.env[name];

const SECRET_NAME = /^[A-Z][A-Z0-9_]*$/;

export interface HttpRegistryOptions extends RegistryOptions {
  /**
   * The bearer token, named as a secret and looked up in `secrets` when a request is made.
   * A token is never given literally.
   */
  token?: { secret: string } | undefined;
  /** Where secrets come from; the environment by default. */
  secrets?: SecretResolver | undefined;
  /** The local cache directory (default `defaultCacheDir()`), or `false` for no cache. */
  cacheDir?: string | false | undefined;
  /** Per-request timeout in milliseconds (default 30 000). */
  timeoutMs?: number | undefined;
  /** The fetch implementation (default the global one). */
  fetch?: typeof fetch | undefined;
}

/** One version in a part's index (SPEC.md §9.6.1). */
export interface IndexVersion {
  type: 'file' | 'tree';
  integrity: string;
  files: string[];
  /** The part's catalogue metadata as the registry copied it at publish time (SPEC.md §3.1.3): informative, never trusted over the part. */
  metadata?: Record<string, unknown>;
}

const INTEGRITY = /^sha256-[0-9a-f]{64}$/;

/** A relative POSIX path with no empty, `.` or `..` segments. */
function isSafePath(path: string): boolean {
  return path !== '' && !path.includes('\\') && path.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

function parseIndexVersion(value: unknown): IndexVersion | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { type, integrity, files } = value as Record<string, unknown>;
  if ((type !== 'file' && type !== 'tree') || typeof integrity !== 'string' || !INTEGRITY.test(integrity)) return undefined;
  if (!Array.isArray(files) || !files.every((f): f is string => typeof f === 'string' && isSafePath(f))) return undefined;
  if (type === 'file' && files.length !== 1) return undefined;
  if (new Set(files).size !== files.length) return undefined;
  const { metadata } = value as Record<string, unknown>;
  return { type, integrity, files, ...(typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata) ? { metadata: metadata as Record<string, unknown> } : {}) };
}

/**
 * Resolves registry references from a remote registry over HTTP, following the HTTP registry
 * profile (SPEC.md §9.6.1): `GET <base>/<kind>/<registry>/<name>/index.json` lists the part's
 * versions with their content hashes, the highest version matching the reference's constraint
 * is chosen (§9.3), and its files are downloaded from `<base>/<kind>/<registry>/<name>/<version>/<path>`.
 * Downloaded content must hash to the index's integrity. Exact versions are cached locally and
 * served from the cache without a request, so a locked agent resolves offline once fetched.
 */
export class HttpRegistry implements RegistryResolver {
  readonly baseUrl: string;
  readonly options: HttpRegistryOptions;
  readonly cache: RegistryCache | undefined;

  constructor(baseUrl: string, options: HttpRegistryOptions = {}) {
    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      throw new TypeError(`registry URL ${JSON.stringify(baseUrl)} is not a URL`);
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new TypeError(`registry URL ${baseUrl} must be http: or https:`);
    if (url.username !== '' || url.password !== '') {
      throw new TypeError('registry URL must not carry credentials; name the token as a secret with { token: { secret: NAME } }');
    }
    if (options.token !== undefined && !SECRET_NAME.test(options.token.secret)) {
      throw new TypeError(`registry token secret name "${options.token.secret}" must match [A-Z][A-Z0-9_]*`);
    }
    url.search = '';
    url.hash = '';
    this.baseUrl = url.href.endsWith('/') ? url.href : `${url.href}/`;
    this.options = options;
    const cacheDir = options.cacheDir ?? defaultCacheDir();
    this.cache = cacheDir === false ? undefined : new RegistryCache(cacheDir);
  }

  async resolve(ref: RegistryReference): Promise<Resolved> {
    const registry = registryOf(ref, this.options);
    const part = `${ref.kind}://${registry}/${ref.name}`;
    const resolved = (version: string, content: Content, integrity: string): Resolved => ({
      version,
      url: canonicalReference(ref.kind, registry, ref.name, version),
      content,
      integrity,
    });

    if (isExactVersion(ref.version)) {
      const cached = await this.cache?.get(ref.kind, registry, ref.name, ref.version!);
      if (cached) return resolved(ref.version!, cached.content, cached.integrity);
    }

    const partUrl = this.#partUrl(ref, registry);
    const versions = await this.#index(ref, registry);
    const version = selectVersion(Object.keys(versions), ref.version);
    if (version === undefined) {
      throw new ResolveError('not-found', `${ref.raw}: no version matching ${ref.version ?? 'any release'} (available: ${Object.keys(versions).join(', ') || 'none'})`);
    }
    const entry = parseIndexVersion(versions[version]);
    if (!entry) throw new ResolveError('registry-error', `${ref.raw}: the registry's index entry for ${part}@${version} is malformed`);

    const cached = await this.cache?.get(ref.kind, registry, ref.name, version);
    if (cached && cached.integrity === entry.integrity) return resolved(version, cached.content, cached.integrity);

    const versionUrl = `${partUrl}${encodeURIComponent(version)}/`;
    const files = new Map<string, Uint8Array>();
    for (const path of entry.files) {
      const fileResponse = await this.#get(versionUrl + path.split('/').map(encodeURIComponent).join('/'), ref);
      if (!fileResponse.ok) {
        throw new ResolveError('registry-error', `${ref.raw}: the registry answered ${fileResponse.status} for ${path} of ${part}@${version}`);
      }
      files.set(path, new Uint8Array(await fileResponse.arrayBuffer()));
    }
    const content: Content = entry.type === 'file' ? { type: 'file', data: files.get(entry.files[0]!)! } : { type: 'tree', files };
    const integrity = integrityOf(content);
    if (integrity !== entry.integrity) {
      throw new ResolveError('integrity-mismatch', `${ref.raw}: ${part}@${version} downloaded as ${integrity} but the registry lists ${entry.integrity}`);
    }
    await this.cache?.put(ref.kind, registry, ref.name, version, content, entry.files[0]!);
    return resolved(version, content, integrity);
  }

  /**
   * A part's versions as the registry's index lists them, each with the catalogue `metadata` the
   * registry copied, if any, so a gallery can list parts without downloading them (SPEC.md §3.1.3).
   * The metadata is informative: the part's own content is authoritative.
   */
  async versions(ref: RegistryReference): Promise<Record<string, IndexVersion>> {
    const registry = registryOf(ref, this.options);
    const versions: Record<string, IndexVersion> = {};
    for (const [version, value] of Object.entries(await this.#index(ref, registry))) {
      const entry = parseIndexVersion(value);
      if (entry) versions[version] = entry;
    }
    return versions;
  }

  #partUrl(ref: RegistryReference, registry: string): string {
    return `${this.baseUrl}${[ref.kind, registry, ref.name].map(encodeURIComponent).join('/')}/`;
  }

  /** The raw `versions` of a part's index. */
  async #index(ref: RegistryReference, registry: string): Promise<Record<string, unknown>> {
    const part = `${ref.kind}://${registry}/${ref.name}`;
    const response = await this.#get(`${this.#partUrl(ref, registry)}index.json`, ref);
    if (response.status === 404) throw new ResolveError('not-found', `${ref.raw}: no ${part} in the registry`);
    if (!response.ok) throw new ResolveError('registry-error', `${ref.raw}: the registry answered ${response.status} for ${part}`);
    try {
      const body = (await response.json()) as { versions?: unknown };
      if (typeof body.versions !== 'object' || body.versions === null || Array.isArray(body.versions)) throw new Error();
      return body.versions as Record<string, unknown>;
    } catch {
      throw new ResolveError('registry-error', `${ref.raw}: the registry's index for ${part} is not a valid index`);
    }
  }

  async #get(url: string, ref: RegistryReference): Promise<Response> {
    const headers: Record<string, string> = { Accept: 'application/json, application/octet-stream' };
    const token = this.options.token;
    if (token !== undefined) {
      const value = (this.options.secrets ?? envSecrets)(token.secret);
      if (value === undefined || value === '') {
        throw new ResolveError('registry-error', `${ref.raw}: the registry token secret ${token.secret} is not set`);
      }
      headers.Authorization = `Bearer ${value}`;
    }
    try {
      return await (this.options.fetch ?? fetch)(url, { headers, signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000) });
    } catch (error) {
      // The message names the URL and the failure, never the token.
      throw new ResolveError('registry-error', `${ref.raw}: could not reach the registry at ${url} (${(error as Error).message})`);
    }
  }
}
