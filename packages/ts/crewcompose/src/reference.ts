import { posix } from 'node:path';

/** Registry reference kinds: those of agent/v1 (including `knowledge` for knowledge sources, `evals` for eval suites, `schemas` for output schemas and `ui-lib` for ui@1 component libraries), plus `agent` and `pattern`, which crew/v1 uses. */
export const REGISTRY_KINDS = [
  'skills',
  'prompts',
  'ext',
  'guardsets',
  'toolsets',
  'mcp',
  'knowledge',
  'schemas',
  'ui-lib',
  'agent',
  'pattern',
  'evals',
] as const;
export type RegistryKind = (typeof REGISTRY_KINDS)[number];

export interface FileReference {
  scheme: 'file';
  raw: string;
  /** Normalised POSIX path relative to the config's directory. */
  path: string;
}

export interface RegistryReference {
  scheme: 'registry';
  raw: string;
  kind: RegistryKind;
  /** Undefined for a bare reference, which resolves against the runtime's default registry. */
  registry: string | undefined;
  name: string;
  /** Version constraint as written: a full or partial semantic version. */
  version: string | undefined;
  /** `sha256-<hex>` content pin. */
  integrity: string | undefined;
}

export type Reference = FileReference | RegistryReference;

export type ReferenceErrorCode = 'invalid-reference' | 'reference-kind' | 'file-escape';

export type ParseReferenceResult =
  | { ok: true; ref: Reference }
  | { ok: false; code: ReferenceErrorCode; message: string };

export interface ParseReferenceOptions {
  /** The registry kind the field expects. A registry reference of any other kind is rejected. */
  kind?: RegistryKind;
  /** Accept a bare `<name>[@<version>]` (only `extensions` in agent/v1 and `pattern` in crew/v1 do). */
  allowBare?: boolean;
  /** Accept only `file:` references. */
  fileOnly?: boolean;
}

const NAME = '[a-z0-9][a-z0-9._-]*';
const REGISTRY = '[a-z0-9][a-z0-9.-]*';
const VERSION = '[0-9]+(?:\\.[0-9]+(?:\\.[0-9]+(?:-[0-9A-Za-z.-]+)?)?)?';
const INTEGRITY = 'sha256-[0-9a-f]{64}';

const REGISTRY_RE = new RegExp(
  `^([a-z][a-z-]*)://(${REGISTRY})/(${NAME})(?:@(${VERSION}))?(?:#(${INTEGRITY}))?$`,
);
const BARE_RE = new RegExp(`^(${NAME})(?:@(${VERSION}))?(?:#(${INTEGRITY}))?$`);

function fail(code: ReferenceErrorCode, message: string): ParseReferenceResult {
  return { ok: false, code, message };
}

function isRegistryKind(value: string): value is RegistryKind {
  return (REGISTRY_KINDS as readonly string[]).includes(value);
}

/** Parse one reference string. */
export function parseReference(raw: string, options: ParseReferenceOptions = {}): ParseReferenceResult {
  if (raw.startsWith('file:')) return parseFileReference(raw);
  if (options.fileOnly) {
    return fail('reference-kind', `expected a file: reference, got "${raw}"`);
  }

  const registryMatch = REGISTRY_RE.exec(raw);
  if (registryMatch) {
    const [, kind = '', registry, name = '', version, integrity] = registryMatch;
    if (!isRegistryKind(kind)) {
      return fail('invalid-reference', `unknown reference kind "${kind}://" (known kinds: ${REGISTRY_KINDS.map((k) => `${k}://`).join(', ')})`);
    }
    if (options.kind && kind !== options.kind) {
      return fail('reference-kind', `expected a ${options.kind}:// reference, got ${kind}://`);
    }
    return { ok: true, ref: { scheme: 'registry', raw, kind, registry, name, version, integrity } };
  }

  if (options.allowBare && options.kind) {
    const bareMatch = BARE_RE.exec(raw);
    if (bareMatch) {
      const [, name = '', version, integrity] = bareMatch;
      return {
        ok: true,
        ref: { scheme: 'registry', raw, kind: options.kind, registry: undefined, name, version, integrity },
      };
    }
  }

  const expected = options.kind ? `${options.kind}://<registry>/<name>[@<version>][#sha256-<hex>]` : '<kind>://<registry>/<name>[@<version>][#sha256-<hex>]';
  const bare = options.allowBare ? ', <name>[@<version>]' : '';
  return fail('invalid-reference', `"${raw}" is not a valid reference (expected ${expected}${bare} or file:<relative path>)`);
}

function parseFileReference(raw: string): ParseReferenceResult {
  const rest = raw.slice('file:'.length);
  if (rest === '') return fail('invalid-reference', 'file: reference has an empty path');
  if (/[\s#?]/.test(rest)) return fail('invalid-reference', `file: path "${rest}" must not contain whitespace, # or ?`);
  if (rest.includes('\\')) return fail('invalid-reference', `file: path "${rest}" must use forward slashes`);
  if (rest.startsWith('/') || rest.startsWith('~') || /^[A-Za-z]:/.test(rest)) {
    return fail('file-escape', `file: path "${rest}" must be relative to the config's directory`);
  }
  const normalised = posix.normalize(rest).replace(/\/+$/, '');
  if (normalised === '..' || normalised.startsWith('../')) {
    return fail('file-escape', `file: path "${rest}" escapes the config's directory`);
  }
  if (normalised === '.' || normalised === '') {
    return fail('invalid-reference', `file: path "${rest}" must name a file or directory inside the config's directory`);
  }
  return { ok: true, ref: { scheme: 'file', raw, path: normalised } };
}

/** Canonical exact reference for a resolved registry part, e.g. `skills://skillhub/code-review@1.4.2`. */
export function canonicalReference(kind: RegistryKind, registry: string, name: string, version: string): string {
  return `${kind}://${registry}/${name}@${version}`;
}

interface SemVer {
  parts: [number, number, number];
  prerelease: string | undefined;
}

function parseSemVer(version: string): SemVer | undefined {
  const match = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z.-]+))?$/.exec(version);
  if (!match) return undefined;
  return { parts: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease: match[4] };
}

function comparePrerelease(a: string | undefined, b: string | undefined): number {
  if (a === b) return 0;
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  const as = a.split('.');
  const bs = b.split('.');
  for (let i = 0; i < Math.max(as.length, bs.length); i++) {
    const x = as[i];
    const y = bs[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^[0-9]+$/.test(x);
    const yn = /^[0-9]+$/.test(y);
    if (xn && yn) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d;
    } else if (xn !== yn) {
      return xn ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/** Compare two exact semantic versions. Invalid versions sort first. */
export function compareVersions(a: string, b: string): number {
  const x = parseSemVer(a);
  const y = parseSemVer(b);
  if (!x || !y) return x ? 1 : y ? -1 : 0;
  for (let i = 0; i < 3; i++) {
    const d = x.parts[i]! - y.parts[i]!;
    if (d !== 0) return d;
  }
  return comparePrerelease(x.prerelease, y.prerelease);
}

/** Whether a version constraint names exactly one version (`1.4.2`, `1.4.2-rc.1`) rather than a range. */
export function isExactVersion(constraint: string | undefined): boolean {
  return constraint !== undefined && parseSemVer(constraint) !== undefined;
}

/**
 * Whether an exact version satisfies a reference's version constraint.
 * No constraint matches any release; `1` matches 1.x.y; `1.4` matches 1.4.y;
 * a full version matches only itself. Pre-releases match only an exact constraint.
 */
export function satisfies(version: string, constraint: string | undefined): boolean {
  const parsed = parseSemVer(version);
  if (!parsed) return false;
  if (constraint === undefined) return parsed.prerelease === undefined;
  if (parseSemVer(constraint)) return compareVersions(version, constraint) === 0;
  if (parsed.prerelease !== undefined) return false;
  const want = constraint.split('.').map(Number);
  return want.every((n, i) => parsed.parts[i] === n);
}

/** Highest version in `available` that satisfies `constraint`. */
export function selectVersion(available: readonly string[], constraint: string | undefined): string | undefined {
  return available
    .filter((v) => satisfies(v, constraint))
    .sort(compareVersions)
    .at(-1);
}
