import { parse as parseYamlValue } from 'yaml';
import { contentFile } from './content.ts';
import type { DiagnosticCode } from './diagnostics.ts';
import { isObject, pointer, type ReferenceSite } from './locations.ts';
import { resolvePinned, type Lock } from './lock.ts';
import { parseReference, type Reference, type RegistryKind } from './reference.ts';
import { ResolveError, type ResolveContext } from './resolver.ts';
import { schemaIssues, validateExtensionSchema } from './schemas.ts';

/** A declared extension that resolved and loaded. */
export interface ExtensionInfo {
  ref: string;
  id: string;
  version: string;
  blocks: string[];
  events: string[];
}

export interface ExtensionManifest {
  spec: 'extension/v1';
  id: string;
  version: string;
  blocks?: Record<string, { schema: unknown; references?: Record<string, RegistryKind> }>;
  events?: { name: string }[];
}

const EXTENSION_MANIFESTS = ['extension.yaml', 'extension.yml', 'extension.json'];

/** Resolve one declared extension (held to the lock) and read its manifest. */
export async function loadExtension(
  ref: Reference,
  context: ResolveContext,
  lock: Lock | undefined,
): Promise<{ manifest: ExtensionManifest; info: ExtensionInfo } | { code: DiagnosticCode; message: string }> {
  let resolved;
  try {
    resolved = await resolvePinned(ref, context, lock, { pinFiles: true });
  } catch (error) {
    if (!(error instanceof ResolveError)) throw error;
    const code: DiagnosticCode =
      error.code === 'file-escape' ? 'file-escape' : error.code === 'integrity-mismatch' ? 'integrity-mismatch' : 'extension-unresolved';
    return { code, message: error.message };
  }

  const file = EXTENSION_MANIFESTS.map((name) => contentFile(resolved.content, name)).find((data) => data !== undefined);
  if (!file) return { code: 'extension-invalid', message: `${ref.raw} has no ${EXTENSION_MANIFESTS.join(' or ')}` };
  let manifest: unknown;
  try {
    manifest = parseYamlValue(new TextDecoder().decode(file));
  } catch (error) {
    return { code: 'extension-invalid', message: `${ref.raw}: manifest is not valid YAML: ${(error as Error).message}` };
  }
  if (!validateExtensionSchema(manifest)) {
    const issues = schemaIssues(validateExtensionSchema.errors).map((i) => `${i.pointer || '/'} ${i.message}`);
    return { code: 'extension-invalid', message: `${ref.raw}: invalid extension manifest: ${issues.join('; ')}` };
  }
  const m = manifest as ExtensionManifest;
  if (ref.scheme === 'registry' && m.id !== ref.name) {
    return { code: 'extension-invalid', message: `${ref.raw} resolved to extension "${m.id}", not "${ref.name}"` };
  }
  if (resolved.version !== undefined && m.version !== resolved.version) {
    return { code: 'extension-invalid', message: `${ref.raw} resolved to version ${resolved.version} but its manifest says ${m.version}` };
  }
  return {
    manifest: m,
    info: {
      ref: ref.raw,
      id: m.id,
      version: m.version,
      blocks: Object.keys(m.blocks ?? {}),
      events: (m.events ?? []).map((e) => e.name),
    },
  };
}

/** The value at a JSON Pointer inside a value, or undefined. */
export function valueAt(value: unknown, ptr: string): unknown {
  let current = value;
  for (const segment of ptr.slice(1).split('/').map((p) => p.replaceAll('~1', '/').replaceAll('~0', '~'))) {
    if (Array.isArray(current) && /^(0|[1-9][0-9]*)$/.test(segment)) current = current[Number(segment)];
    else if (isObject(current) && Object.hasOwn(current, segment)) current = current[segment];
    else return undefined;
  }
  return current;
}

/**
 * The references inside the extension blocks a document uses: each block's manifest names
 * them by JSON Pointer (`references: { /library: ui-lib }`), and they are checked and locked
 * like core references.
 */
export function blockReferenceSites(doc: unknown, manifests: readonly ExtensionManifest[]): ReferenceSite[] {
  const sites: ReferenceSite[] = [];
  if (!isObject(doc)) return sites;
  for (const manifest of manifests) {
    for (const [key, block] of Object.entries(manifest.blocks ?? {})) {
      if (!Object.hasOwn(doc, key)) continue;
      for (const [ptr, kind] of Object.entries(block.references ?? {})) {
        const raw = valueAt(doc[key], ptr);
        if (raw !== undefined) sites.push({ pointer: pointer([key]) + ptr, raw, options: { kind } });
      }
    }
  }
  return sites;
}

/** Every reference inside an agent document's extension blocks, loading its declared extensions to find them. */
export async function extensionReferenceSites(doc: unknown, context: ResolveContext, lock: Lock | undefined): Promise<ReferenceSite[]> {
  if (!isObject(doc) || doc.spec === 'crew/v1' || doc.spec === 'crew/v2' || !Array.isArray(doc.extensions)) return [];
  const manifests: ExtensionManifest[] = [];
  for (const raw of doc.extensions) {
    const parsed = parseReference(typeof raw === 'string' ? raw : '', { kind: 'ext', allowBare: true });
    if (!parsed.ok) continue;
    const loaded = await loadExtension(parsed.ref, context, lock);
    if (!('code' in loaded)) manifests.push(loaded.manifest);
  }
  return blockReferenceSites(doc, manifests);
}
