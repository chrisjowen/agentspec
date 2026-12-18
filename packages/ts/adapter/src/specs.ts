import { parseContextPolicy } from './context.ts';
import { parseFallbackRule } from './fallback.ts';
import type { McpServerSpec, ModelPreferences, Reasoning, RemoteSpec, WorkspaceSpec } from './types.ts';

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

const globs = (value: unknown, fallback: string[]): string[] => (Array.isArray(value) ? value.map(String) : fallback);

/** A validated `workspace` block (an agent's, or a crew's `overrides.workspace`) with its defaults applied. */
export function workspaceSpec(workspace: Json): WorkspaceSpec {
  const network = isObject(workspace.network) ? workspace.network : {};
  return {
    ...(typeof workspace.cwd === 'string' ? { cwd: workspace.cwd } : {}),
    read: globs(workspace.read, ['**']),
    write: globs(workspace.write, []),
    deny: globs(workspace.deny, []),
    allow: globs(network.allow, []),
    enforce: workspace.enforce === 'best_effort' ? 'best_effort' : 'required',
  };
}

export function modelPreferences(model: Json): ModelPreferences {
  const prefs: ModelPreferences = { prefer: Array.isArray(model.prefer) ? model.prefer.map(String) : [] };
  if (typeof model.reasoning === 'string') prefs.reasoning = model.reasoning as Reasoning;
  if (model.min_context !== undefined) prefs.minContext = parseContext(model.min_context as number | string);
  if (Array.isArray(model.fallback)) prefs.fallback = model.fallback.filter(isObject).map((rule) => parseFallbackRule(rule, parseContext));
  if (isObject(model.context)) prefs.context = parseContextPolicy(model.context, parseContext);
  return prefs;
}

/** `200k` → 200000, `1m` → 1000000; integers pass through. */
export function parseContext(value: number | string): number {
  if (typeof value === 'number') return value;
  const match = /^([1-9][0-9]*)([kKmM]?)$/.exec(value);
  if (!match) return Number.NaN;
  const unit = match[2]!.toLowerCase();
  return Number(match[1]) * (unit === 'k' ? 1_000 : unit === 'm' ? 1_000_000 : 1);
}

/** `30s` → 30000; `500ms`, `15m` and `2h` likewise. */
export function parseDuration(value: string): number {
  const match = /^([1-9][0-9]*)(ms|s|m|h)$/.exec(value);
  if (!match) return Number.NaN;
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[match[2] as 'ms' | 's' | 'm' | 'h'];
  return Number(match[1]) * unit;
}

/** A validated `remote:` block as a {@link RemoteSpec}. */
export function remoteSpec(remote: Json): RemoteSpec {
  const spec: RemoteSpec = { protocol: remote.protocol as RemoteSpec['protocol'], headers: stringMap(remote.headers) };
  if (typeof remote.card === 'string') spec.card = remote.card;
  if (typeof remote.url === 'string') spec.url = remote.url;
  if (typeof remote.tool === 'string') spec.tool = remote.tool;
  if (isObject(remote.auth) && typeof remote.auth.bearer === 'string') spec.bearer = remote.auth.bearer;
  if (typeof remote.timeout === 'string') spec.timeoutMs = parseDuration(remote.timeout);
  return spec;
}

function stringMap(value: unknown): Record<string, string> {
  return isObject(value) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, String(v)])) : {};
}

export function serverSpec(name: string, server: Json): McpServerSpec {
  if (typeof server.url === 'string') {
    return { name, transport: 'http', url: server.url, headers: stringMap(server.headers) };
  }
  return {
    name,
    transport: 'stdio',
    command: String(server.command),
    args: Array.isArray(server.args) ? server.args.map(String) : [],
    env: stringMap(server.env),
  };
}
