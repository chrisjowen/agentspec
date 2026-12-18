import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { integrityOf, type Content } from './content.ts';
import type { RegistryKind } from './reference.ts';

/**
 * The default cache directory: `$CREWCOMPOSE_CACHE_DIR`, else `$XDG_CACHE_HOME/crewcompose/registry`,
 * else `~/.cache/crewcompose/registry`.
 */
export function defaultCacheDir(): string {
  const env = process.env;
  if (env.CREWCOMPOSE_CACHE_DIR) return env.CREWCOMPOSE_CACHE_DIR;
  return join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'crewcompose', 'registry');
}

/** One cached version of a part, as stored on disk. */
interface CacheRecord {
  integrity: string;
  type: 'file' | 'tree';
  /** Path → base64 bytes. A file part has exactly one entry. */
  files: Record<string, string>;
}

/**
 * A local cache of downloaded parts, one JSON file per exact version:
 * `<dir>/<kind>/<registry>/<name>/<version>.json`. Published versions are immutable, so a
 * cached version is served without asking the registry; every read re-hashes the content
 * and treats a record that no longer matches as a miss. The Python package uses the same layout.
 */
export class RegistryCache {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }

  #path(kind: RegistryKind, registry: string, name: string, version: string): string {
    return join(this.dir, kind, registry, name, `${version}.json`);
  }

  async get(kind: RegistryKind, registry: string, name: string, version: string): Promise<{ content: Content; integrity: string } | undefined> {
    let record: CacheRecord;
    try {
      record = JSON.parse(await readFile(this.#path(kind, registry, name, version), 'utf8')) as CacheRecord;
    } catch {
      return undefined;
    }
    const files = Object.entries(record.files ?? {}).map(([path, data]) => [path, new Uint8Array(Buffer.from(String(data), 'base64'))] as const);
    let content: Content;
    if (record.type === 'file' && files.length === 1) content = { type: 'file', data: files[0]![1] };
    else if (record.type === 'tree') content = { type: 'tree', files: new Map(files) };
    else return undefined;
    const integrity = integrityOf(content);
    return integrity === record.integrity ? { content, integrity } : undefined;
  }

  async put(kind: RegistryKind, registry: string, name: string, version: string, content: Content, fileName: string): Promise<void> {
    const files =
      content.type === 'file'
        ? { [fileName]: Buffer.from(content.data).toString('base64') }
        : Object.fromEntries([...content.files].map(([path, data]) => [path, Buffer.from(data).toString('base64')]));
    const record: CacheRecord = { integrity: integrityOf(content), type: content.type, files };
    const path = this.#path(kind, registry, name, version);
    await mkdir(dirname(path), { recursive: true });
    // Write then rename, so a concurrent reader never sees half a record.
    const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temp, JSON.stringify(record));
    await rename(temp, path);
  }
}
