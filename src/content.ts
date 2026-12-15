import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

/** The bytes a reference resolves to: one file, or a directory tree keyed by POSIX relative path. */
export type Content =
  | { type: 'file'; data: Uint8Array }
  | { type: 'tree'; files: ReadonlyMap<string, Uint8Array> };

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function compareBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * Content hash in `sha256-<hex>` form.
 * A file hashes its bytes. A tree hashes the listing of `<sha256 hex of file>  <path>\n`
 * lines sorted by path bytewise, the same lines `sha256sum` prints.
 */
export function integrityOf(content: Content): string {
  if (content.type === 'file') return `sha256-${sha256Hex(content.data)}`;
  const paths = [...content.files.keys()].sort(compareBytes);
  const listing = paths.map((p) => `${sha256Hex(content.files.get(p)!)}  ${p}\n`).join('');
  return `sha256-${sha256Hex(listing)}`;
}

/** Read one file of a resolved part by path; a file part answers to any name. */
export function contentFile(content: Content, path: string): Uint8Array | undefined {
  return content.type === 'file' ? content.data : content.files.get(path);
}

export class ContainmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContainmentError';
  }
}

export function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && rel !== '..');
}

/**
 * Read `target` (a file or directory) as Content. Symbolic links are followed only
 * while they stay inside `root`; anything that resolves outside throws ContainmentError.
 */
export async function readContent(root: string, target: string): Promise<Content> {
  const realRoot = await realpath(root);
  const realTarget = await realpath(target);
  if (!isInside(realRoot, realTarget)) {
    throw new ContainmentError(`${target} resolves outside ${root}`);
  }
  const stat = await lstat(realTarget);
  if (stat.isFile()) return { type: 'file', data: await readFile(realTarget) };
  const files = new Map<string, Uint8Array>();
  await walk(realRoot, realTarget, '', files, new Set([realTarget]));
  return { type: 'tree', files };
}

async function walk(
  realRoot: string,
  dir: string,
  prefix: string,
  files: Map<string, Uint8Array>,
  ancestors: ReadonlySet<string>,
): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const path = prefix + entry.name;
    const real = entry.isSymbolicLink() ? await realpath(full) : full;
    if (!isInside(realRoot, real)) throw new ContainmentError(`${full} links outside ${realRoot}`);
    const stat = await lstat(real);
    if (stat.isDirectory()) {
      if (ancestors.has(real)) throw new ContainmentError(`${full} links back to one of its parents`);
      await walk(realRoot, real, `${path}/`, files, new Set([...ancestors, real]));
    } else if (stat.isFile()) {
      files.set(path, await readFile(real));
    }
  }
}
