import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { normalizePath, pathAllowed, urlAllowed, urlHost, type Access } from 'agentspec';
import type { Decision } from './policy.ts';
import type { JsonSchema, WorkspaceSpec } from './types.ts';

/** Which arguments of a tool are paths (read or written) and which are URLs. */
export interface ToolArguments {
  paths?: Record<string, Access>;
  urls?: string[];
  /**
   * The tool reaches files or the network in ways its arguments do not show (a shell, say).
   * While a `required` workspace applies, the emulated guard denies it.
   */
  unbounded?: boolean;
}

/** What one tool call touches, as the workspace guard and `match.path` / `match.host` see it. */
export interface CallTargets {
  /** Paths relative to the workspace root, or the argument as given when it lies outside the root. */
  paths: { path: string; access: Access; outside?: boolean }[];
  /** The URLs the call reaches. */
  urls: string[];
}

/**
 * The path and URL arguments a function tool's JSON Schema declares: top-level string
 * properties (or arrays of strings) with `format: path` (read, or written when the property
 * says `x-access: write`) and with `format: uri`.
 */
export function argumentsOf(parameters: JsonSchema): ToolArguments {
  const out: ToolArguments = {};
  const properties = parameters.properties;
  if (typeof properties !== 'object' || properties === null) return out;
  for (const [name, raw] of Object.entries(properties as Record<string, JsonSchema>)) {
    const schema = raw.type === 'array' && typeof raw.items === 'object' && raw.items !== null ? (raw.items as JsonSchema) : raw;
    if (schema.format === 'path') (out.paths ??= {})[name] = raw['x-access'] === 'write' || schema['x-access'] === 'write' ? 'write' : 'read';
    else if (schema.format === 'uri') (out.urls ??= []).push(name);
  }
  return out;
}

const strings = (value: unknown): string[] => (typeof value === 'string' ? [value] : Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);

/** The nearest existing ancestor of `path`, with symbolic links resolved, plus the part below it. */
function realPath(path: string): string {
  let existing = path;
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  try {
    return resolve(realpathSync(existing), relative(existing, path));
  } catch {
    return path;
  }
}

const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
};

/**
 * The session's working directory: the most specific `cwd` among the boundaries, so a
 * crew or parent's narrower `cwd` takes effect even when the agent's own workspace also sets
 * one (a crew can narrow a member's `cwd`, never widen it, agent/v1 §6.6). Ties (including no
 * boundary setting one at all) favour the later, more specific grant.
 */
function deepestCwd(root: string, boundaries: readonly WorkspaceSpec[]): string {
  let deepest = root;
  let depth = 0;
  for (const b of boundaries) {
    const candidate = resolve(root, normalizePath(b.cwd) ?? '.');
    const rel = relative(root, candidate);
    const candidateDepth = rel === '' ? 0 : rel.split(sep).length;
    if (candidateDepth >= depth) {
      deepest = candidate;
      depth = candidateDepth;
    }
  }
  return deepest;
}

/**
 * A workspace as one session enforces it: a root the host provides, the agent's own
 * boundary and any boundaries its parent or crew grants (the effective boundary is their
 * intersection), checked on every tool call before the agent's own guards (agent/v1 §6.6).
 */
export class WorkspaceGuard {
  readonly root: string;
  readonly cwd: string;
  readonly boundaries: WorkspaceSpec[];
  /** `required` when any boundary requires it. */
  readonly required: boolean;
  readonly #realRoot: string;

  constructor(root: string, boundaries: WorkspaceSpec[]) {
    this.root = resolve(root);
    this.#realRoot = realPath(this.root);
    this.boundaries = boundaries;
    this.required = boundaries.some((b) => b.enforce === 'required');
    this.cwd = deepestCwd(this.root, boundaries);
  }

  /** The paths and URLs a call's arguments name, by the tool's {@link ToolArguments}. */
  targets(args: Record<string, unknown>, described: ToolArguments | undefined): CallTargets {
    const out: CallTargets = { paths: [], urls: [] };
    for (const [name, access] of Object.entries(described?.paths ?? {})) {
      for (const value of strings(args[name])) {
        const absolute = resolve(this.cwd, value);
        const lexical = inside(this.root, absolute);
        const real = realPath(absolute);
        if (!lexical || !inside(this.#realRoot, real)) out.paths.push({ path: value, access, outside: true });
        else out.paths.push({ path: relative(this.#realRoot, real).split(sep).join('/'), access });
      }
    }
    for (const name of described?.urls ?? []) out.urls.push(...strings(args[name]));
    return out;
  }

  /** The guard's verdict on a tool call: a deny with its reason, or undefined to let the agent's own guards decide. */
  check(tool: string, targets: CallTargets, described: ToolArguments | undefined): Decision | undefined {
    if (this.boundaries.length === 0) return undefined;
    const deny = (reason: string): Decision => ({ verdict: 'deny', reason: `workspace: ${reason}`, asked: false });
    if (described?.unbounded && this.required) return deny(`${tool} reaches files or the network in ways the workspace guard cannot check`);
    for (const target of targets.paths) {
      if (target.outside) return deny(`${target.path} is outside the workspace`);
      for (const b of this.boundaries) {
        if (!pathAllowed(b, target.path, target.access)) return deny(`${target.access} of ${target.path || '.'} is not allowed`);
      }
    }
    for (const url of targets.urls) {
      if (urlHost(url) === undefined) return deny(`${url} is not an http(s) or ws(s) URL`);
      for (const b of this.boundaries) if (!urlAllowed(b.allow, url)) return deny(`${new URL(url).host} is not on the network allow-list`);
    }
    return undefined;
  }

  /** Whether the workspace lets an agent reach a URL (a remote MCP server, a remote agent). */
  allowsUrl(url: string): boolean {
    return this.boundaries.every((b) => urlAllowed(b.allow, url));
  }
}
