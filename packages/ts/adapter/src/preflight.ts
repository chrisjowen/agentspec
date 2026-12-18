import { BindingError } from './errors.ts';
import type { McpServerSpec, RemoteSpec, ResolvedAgent } from './types.ts';

/** Looks up a secret by name. Returns undefined when the secret is not available. */
export type SecretResolver = (name: string) => string | undefined;
/** Looks up a declared environment value by name (agent/v1 §10.2). Returns undefined when the host has none. */
export type EnvironmentResolver = (name: string) => string | undefined;

export const envSecrets: SecretResolver = (name) => process.env[name];

/** A secret or environment value that must be there before a session starts, and is not. */
export interface Missing {
  name: string;
  kind: 'secret' | 'environment';
  users: string[];
}

/**
 * Required secrets or environment values the host does not have. Raised before any session
 * event fires, listing everything missing at once (agent/v1 §10.3, refusal `secret-missing`).
 */
export class SecretsMissingError extends BindingError {
  readonly agent: string;
  readonly missing: Missing[];
  constructor(agent: string, missing: Missing[]) {
    const list = (kind: Missing['kind']) =>
      missing
        .filter((m) => m.kind === kind)
        .map((m) => `${m.name}${m.users.length > 0 ? ` (${m.users.join(', ')})` : ''}`)
        .join(', ');
    const parts = [list('secret') && `missing secrets ${list('secret')}`, list('environment') && `missing environment ${list('environment')}`].filter(Boolean);
    super(`${agent}: cannot start: ${parts.join('; ')}`);
    this.name = 'SecretsMissingError';
    this.agent = agent;
    this.missing = missing;
  }
}

export interface Needs {
  secrets: SecretResolver;
  environment: EnvironmentResolver;
  /** The secrets each function-tool binding needs, by tool name: what the runtime's tool registry publishes. */
  toolSecrets?: Record<string, string[]> | undefined;
  /** Parts a stand-in answers instead (eval doubles): a secret only they use is not needed. */
  stoodIn?: ReadonlySet<string> | undefined;
}

/** What pre-flight found: what is missing, and the parts an optional missing secret disables, with why. */
export interface PreflightResult {
  missing: Missing[];
  disabled: Map<string, string>;
}

/** The parts whose placeholders the runtime fills itself: MCP servers, remote agent tools and remote members. */
const FILLED = /^(?:mcp|tools|members)\./;

/**
 * Every secret an agent needs, by name, plus its tool bindings' secrets. A file that declares
 * its secrets needs all of them. One that does not is held only to the placeholders the
 * runtime fills itself, as before declarations existed: an extension or handler that reads a
 * placeholder from its own block decides what a missing value means.
 */
export function secretNeeds(
  agent: ResolvedAgent,
  toolSecrets: Record<string, string[]> = {},
  stoodIn: ReadonlySet<string> = new Set(),
): Map<string, { optional: boolean; users: Set<string> }> {
  const needs = new Map<string, { optional: boolean; users: Set<string> }>();
  for (const [name, need] of Object.entries(agent.secrets)) {
    const users = agent.secretsDeclared ? need.users : need.users.filter((u) => FILLED.test(u));
    const live = users.filter((u) => !stoodIn.has(u));
    if (users.length > 0 && live.length === 0) continue; // every part that uses it is answered by a stand-in
    if (agent.secretsDeclared || live.length > 0) needs.set(name, { optional: need.optional, users: new Set(live) });
  }
  for (const tool of agent.tools) {
    if (tool.kind !== 'function') continue;
    for (const name of toolSecrets[tool.name] ?? []) {
      if (agent.secretsDeclared && !Object.hasOwn(agent.secrets, name)) {
        throw new BindingError(`tool "${tool.name}" needs secret ${name}, which ${agent.name} does not declare under secrets`);
      }
      // A declared file's used_by, when it wrote one, is the least-exposure boundary: the registry cannot grant a tool a secret used_by does not name.
      const usedBy = agent.secrets[name]?.usedBy;
      if (usedBy && !usedBy.includes(tool.part)) {
        throw new BindingError(`tool "${tool.name}" needs secret ${name}, but ${agent.name}'s secrets.${name}.used_by does not name ${tool.part}; add it to used_by`);
      }
      const need = needs.get(name) ?? { optional: false, users: new Set<string>() };
      need.users.add(tool.part);
      needs.set(name, need);
    }
  }
  return needs;
}

/**
 * Check every secret and environment value the agent needs, before `on_session_start`:
 * a required one that is missing is reported, an optional one disables the parts that use it.
 */
export function preflight(agent: ResolvedAgent, needs: Needs): PreflightResult {
  const result: PreflightResult = { missing: [], disabled: new Map() };
  for (const [name, need] of secretNeeds(agent, needs.toolSecrets, needs.stoodIn)) {
    if (needs.secrets(name) !== undefined) continue;
    if (!need.optional) result.missing.push({ name, kind: 'secret', users: [...need.users].sort() });
    else for (const part of need.users) result.disabled.set(part, `optional secret ${name} is not available`);
  }
  for (const [name, need] of Object.entries(agent.environment)) {
    if (needs.environment(name) === undefined && need.default === undefined) result.missing.push({ name, kind: 'environment', users: need.users });
  }
  return result;
}

/** Throw {@link SecretsMissingError} when pre-flight found anything missing. */
export function assertPreflight(agent: ResolvedAgent, needs: Needs): PreflightResult {
  const result = preflight(agent, needs);
  if (result.missing.length > 0) throw new SecretsMissingError(agent.name, result.missing.sort((a, b) => a.name.localeCompare(b.name)));
  return result;
}

/** The values one part may see: the secrets and environment values whose users include it (least exposure, §10.3). */
export function exposedTo(agent: ResolvedAgent, part: string, needs: Needs): { secrets: Record<string, string>; environment: Record<string, string> } {
  const out = { secrets: {} as Record<string, string>, environment: {} as Record<string, string> };
  for (const [name, need] of secretNeeds(agent, needs.toolSecrets, needs.stoodIn)) {
    const value = need.users.has(part) ? needs.secrets(name) : undefined;
    if (value !== undefined) out.secrets[name] = value;
  }
  for (const [name, need] of Object.entries(agent.environment)) {
    const value = need.users.includes(part) ? (needs.environment(name) ?? need.default) : undefined;
    if (value !== undefined) out.environment[name] = value;
  }
  return out;
}

const SECRET = /\$\{secret:([A-Z][A-Z0-9_]*)\}/g;
const ENV = /\$\{env:([A-Z][A-Z0-9_]*)\}/g;

/** Fill `${secret:NAME}` and `${env:NAME}` placeholders in one string. */
export function fill(value: string, needs: Pick<Needs, 'secrets'> & Partial<Needs>, where: string, defaults: ResolvedAgent['environment'] = {}): string {
  return value
    .replace(SECRET, (_, name: string) => {
      const secret = needs.secrets(name);
      if (secret === undefined) throw new BindingError(`secret ${name} (used by ${where}) is not available`);
      return secret;
    })
    .replace(ENV, (_, name: string) => {
      const env = needs.environment?.(name) ?? defaults[name]?.default;
      if (env === undefined) throw new BindingError(`environment value ${name} (used by ${where}) is not available`);
      return env;
    });
}

/** Fill a remote agent's placeholders in place. */
export function fillRemoteSecrets(remote: RemoteSpec, secrets: SecretResolver, where: string, needs?: Partial<Needs>, defaults?: ResolvedAgent['environment']): RemoteSpec {
  const all = { ...needs, secrets };
  for (const key of ['card', 'url', 'bearer'] as const) {
    const value = remote[key];
    if (value !== undefined) remote[key] = fill(value, all, where, defaults);
  }
  for (const key of Object.keys(remote.headers)) remote.headers[key] = fill(remote.headers[key]!, all, where, defaults);
  return remote;
}

/** Fill an MCP server entry's placeholders in place. */
export function fillServer(server: McpServerSpec, needs: Needs, defaults: ResolvedAgent['environment']): McpServerSpec {
  const where = `mcp server "${server.name}"`;
  const f = (value: string) => fill(value, needs, where, defaults);
  if (server.transport === 'http') {
    server.url = f(server.url);
    for (const key of Object.keys(server.headers)) server.headers[key] = f(server.headers[key]!);
  } else {
    server.command = f(server.command);
    server.args = server.args.map(f);
    for (const key of Object.keys(server.env)) server.env[key] = f(server.env[key]!);
  }
  return server;
}

/** Host variables a local (stdio) MCP server may start with, besides its own `env`: enough to find and run a program, never the host's secrets. */
const BASE_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'USERPROFILE'];

/** The environment a local MCP server starts with: a minimal base plus its own filled `env`, so it never sees another part's secrets. */
export function stdioEnvironment(env: Record<string, string>): Record<string, string> {
  const base: Record<string, string> = {};
  for (const key of BASE_ENV) {
    const value = process.env[key];
    if (value !== undefined) base[key] = value;
  }
  return { ...base, ...env };
}

/**
 * A crew's pre-flight (crew/v1 §13): the crew file's own secrets and environment plus every
 * local member's, all resolved before `on_crew_start`, everything missing reported at once
 * with each user named through the member that brings it in.
 */
export function assertCrewPreflight(
  crew: { name: string; secretsDeclared: boolean; secrets: ResolvedAgent['secrets']; environment: ResolvedAgent['environment'] },
  members: { name: string; agent: ResolvedAgent }[],
  needs: Needs,
): void {
  const own = { ...crew, tools: [] } as unknown as ResolvedAgent;
  const missing = new Map<string, Missing>();
  const collect = (found: Missing[], prefix: string) => {
    for (const m of found) {
      const key = `${m.kind}\0${m.name}`;
      const entry = missing.get(key) ?? { ...m, users: [] };
      entry.users = [...new Set([...entry.users, ...m.users.map((u) => `${prefix}${u}`)])].sort();
      missing.set(key, entry);
    }
  };
  collect(preflight(own, needs).missing, '');
  for (const member of members) collect(preflight(member.agent, needs).missing, `members.${member.name} > `);
  if (missing.size > 0) throw new SecretsMissingError(crew.name, [...missing.values()].sort((a, b) => a.name.localeCompare(b.name)));
}
