import type { Diagnostic } from './diagnostics.ts';
import { isObject, pointer } from './locations.ts';

/** A path access a workspace bounds. */
export type Access = 'read' | 'write';

/**
 * Why a workspace `cwd` is invalid, or undefined when it is fine. Like a `file:` path
 * (agent/v1 §9.5) it is relative and `/`-separated, and once `.` and `..` are resolved it
 * must stay inside the root; unlike one it may name the root itself (`./`).
 */
export function cwdProblem(cwd: string): string | undefined {
  if (/^[/\\]/.test(cwd) || cwd.startsWith('~') || /^[A-Za-z]:/.test(cwd)) return 'must be relative to the workspace root, not absolute or ~';
  if (cwd.includes('\\')) return 'must use / separators';
  if (normalizePath(cwd) === undefined) return 'leaves the workspace root';
  return undefined;
}

/** A relative path with `.`, `..` and empty segments resolved, or undefined when it climbs above its start. `''` is the start itself. */
export function normalizePath(path: string): string | undefined {
  const out: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (out.length === 0) return undefined;
      out.pop();
    } else out.push(segment);
  }
  return out.join('/');
}

/** Why a workspace path glob is malformed, or undefined when it is fine. */
export function pathGlobProblem(glob: string): string | undefined {
  if (glob.startsWith('/') || glob.startsWith('~') || /^[A-Za-z]:/.test(glob)) return 'must be relative to the workspace root, not absolute or ~';
  if (glob.includes('\\')) return 'must use / separators';
  for (const segment of glob.split('/')) {
    if (segment === '') return 'must not have empty segments (a leading, trailing or doubled /)';
    if (segment === '.' || segment === '..') return 'must not have . or .. segments';
    if (segment !== '**' && segment.includes('**')) return '** must be a whole segment';
  }
  return undefined;
}

function segmentMatch(glob: string, segment: string): boolean {
  let pattern = '^';
  for (const ch of glob) {
    if (ch === '*') pattern += '[^/]*';
    else if (ch === '?') pattern += '[^/]';
    else pattern += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`${pattern}$`, 'u').test(segment);
}

function matchSegments(glob: string[], gi: number, path: string[], pi: number): boolean {
  if (gi === glob.length) return pi === path.length;
  if (glob[gi] === '**') {
    for (let k = pi; k <= path.length; k++) if (matchSegments(glob, gi + 1, path, k)) return true;
    return false;
  }
  return pi < path.length && segmentMatch(glob[gi]!, path[pi]!) && matchSegments(glob, gi + 1, path, pi + 1);
}

/**
 * Whether a workspace path glob matches a normalised path relative to the root (`''` is the
 * root). `*` and `?` stay within one segment; `**` is zero or more whole segments, so
 * `src/**` matches `src` and everything below it. Dot files are not special.
 */
export function pathGlobMatch(glob: string, path: string): boolean {
  return matchSegments(glob.split('/'), 0, path === '' ? [] : path.split('/'), 0);
}

/**
 * What a workspace says about one path relative to the root: `deny` wins over `write` and
 * `read`; a write needs a `write` glob, a read a `read` or `write` glob.
 */
export function pathAllowed(bounds: { read: string[]; write: string[]; deny: string[] }, path: string, access: Access): boolean {
  const any = (globs: string[]) => globs.some((g) => pathGlobMatch(g, path));
  if (any(bounds.deny)) return false;
  if (access === 'write') return any(bounds.write);
  return any(bounds.read) || any(bounds.write);
}

const DEFAULT_PORTS: Record<string, number> = { 'http:': 80, 'https:': 443, 'ws:': 80, 'wss:': 443 };

/** Whether a `network.allow` host pattern (`host`, `*.host`, `[v6]`, each with an optional `:port`) admits a host and port. */
export function hostMatch(pattern: string, host: string, port: number | undefined): boolean {
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(pattern.toLowerCase());
  if (!match) return false;
  const [, name, wantPort] = match;
  if (wantPort !== undefined && Number(wantPort) !== port) return false;
  const actual = host.toLowerCase();
  if (name!.startsWith('*.')) return actual.endsWith(name!.slice(1)) && actual.length > name!.length - 1;
  return actual === name;
}

/** The host and effective port of a URL, or undefined when it is not an http(s) or ws(s) URL. */
export function urlHost(value: string): { host: string; port: number } | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const port = url.port !== '' ? Number(url.port) : DEFAULT_PORTS[url.protocol];
  if (port === undefined || url.hostname === '') return undefined;
  return { host: url.hostname, port };
}

/** Whether a URL's host is on a `network.allow` list. Anything that is not an http(s) or ws(s) URL is not. */
export function urlAllowed(allow: readonly string[], value: string): boolean {
  const target = urlHost(value);
  return target !== undefined && allow.some((pattern) => hostMatch(pattern, target.host, target.port));
}

/** Check a `workspace` block (an agent's, or a crew member's `overrides.workspace`): its `cwd` and path globs. */
export function workspaceDiagnostics(workspace: unknown, at: (string | number)[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  if (!isObject(workspace)) return out;
  if (typeof workspace.cwd === 'string') {
    const problem = cwdProblem(workspace.cwd);
    if (problem) out.push({ code: 'workspace-escape', pointer: pointer([...at, 'cwd']), message: `cwd "${workspace.cwd}" ${problem}` });
  }
  for (const key of ['read', 'write', 'deny']) {
    const globs = workspace[key];
    if (!Array.isArray(globs)) continue;
    globs.forEach((glob, i) => {
      if (typeof glob !== 'string') return;
      const problem = pathGlobProblem(glob);
      if (problem) out.push({ code: 'workspace-glob', pointer: pointer([...at, key, i]), message: `path glob "${glob}" ${problem}` });
    });
  }
  return out;
}

/**
 * An agent's remote endpoints (remote MCP servers and remote agent tools) whose hosts its
 * `workspace.network.allow` does not list: a runtime could never connect to them.
 */
export function egressDiagnostics(doc: Record<string, unknown>): Diagnostic[] {
  const workspace = doc.workspace;
  if (!isObject(workspace)) return [];
  const network = isObject(workspace.network) ? workspace.network : {};
  const allow = Array.isArray(network.allow) ? network.allow.filter((h): h is string => typeof h === 'string') : [];
  const out: Diagnostic[] = [];
  const check = (url: unknown, at: (string | number)[], what: string) => {
    if (typeof url !== 'string' || url.includes('${') || urlAllowed(allow, url)) return;
    out.push({ code: 'workspace-egress', pointer: pointer(at), message: `${what} at ${url} is not on workspace.network.allow` });
  };
  if (isObject(doc.mcp)) {
    for (const [name, server] of Object.entries(doc.mcp)) if (isObject(server)) check(server.url, ['mcp', name, 'url'], `MCP server "${name}"`);
  }
  if (isObject(doc.tools)) {
    for (const [name, tool] of Object.entries(doc.tools)) {
      if (!isObject(tool) || !isObject(tool.remote)) continue;
      for (const key of ['card', 'url']) check(tool.remote[key], ['tools', name, 'remote', key], `remote agent "${name}"`);
    }
  }
  return out;
}

/** Crew members' and templates' `overrides.workspace`: well-formed, and only on local members (a remote agent is never changed). */
export function overrideDiagnostics(doc: Record<string, unknown>): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const section of ['members', 'templates']) {
    const entries = doc[section];
    if (!isObject(entries)) continue;
    for (const [name, entry] of Object.entries(entries)) {
      if (!isObject(entry) || !isObject(entry.overrides) || !('workspace' in entry.overrides)) continue;
      const at = [section, name, 'overrides', 'workspace'];
      if ('remote' in entry) out.push({ code: 'member-override', pointer: pointer(at), message: "overrides never change a remote agent; its workspace is its owner's" });
      else out.push(...workspaceDiagnostics(entry.overrides.workspace, at));
    }
  }
  return out;
}
