import { BindingError } from './errors.ts';
import type { McpServerSpec, RemoteSpec } from './types.ts';

/** Looks up a secret by name. Returns undefined when the secret is not available. */
export type SecretResolver = (name: string) => string | undefined;

export const envSecrets: SecretResolver = (name) => process.env[name];
const PLACEHOLDER = /\$\{secret:([A-Z][A-Z0-9_]*)\}/g;

export function fill(value: string, secrets: SecretResolver, where: string): string {
  return value.replace(PLACEHOLDER, (_, name: string) => {
    const secret = secrets(name);
    if (secret === undefined) throw new BindingError(`secret ${name} (used by ${where}) is not available`);
    return secret;
  });
}

/** Fill every `${secret:NAME}` placeholder in the strings of a JSON value (a memory or knowledge source's `with:`). */
export function fillDeep<T>(value: T, secrets: SecretResolver, where: string): T {
  if (typeof value === 'string') return fill(value, secrets, where) as T;
  if (Array.isArray(value)) return value.map((item) => fillDeep(item, secrets, where)) as T;
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillDeep(item, secrets, where)])) as T;
  }
  return value;
}

/**
 * A resolver that remembers every secret it hands out, by value, so a session can keep
 * filled secrets out of what it stores.
 */
export function trackSecrets(secrets: SecretResolver): { resolver: SecretResolver; filled: Map<string, string> } {
  const filled = new Map<string, string>();
  return {
    filled,
    resolver: (name) => {
      const value = secrets(name);
      if (value !== undefined && value !== '') filled.set(value, name);
      return value;
    },
  };
}

/** Fill a remote agent's `${secret:NAME}` placeholders in place. */
export function fillRemoteSecrets(remote: RemoteSpec, secrets: SecretResolver, where: string): RemoteSpec {
  for (const key of ['card', 'url', 'bearer'] as const) {
    const value = remote[key];
    if (value !== undefined) remote[key] = fill(value, secrets, where);
  }
  for (const key of Object.keys(remote.headers)) remote.headers[key] = fill(remote.headers[key]!, secrets, where);
  return remote;
}

export function fillSecrets(server: McpServerSpec, secrets: SecretResolver): McpServerSpec {
  const where = `mcp server "${server.name}"`;
  if (server.transport === 'http') {
    server.url = fill(server.url, secrets, where);
    for (const key of Object.keys(server.headers)) server.headers[key] = fill(server.headers[key]!, secrets, where);
  } else {
    server.command = fill(server.command, secrets, where);
    server.args = server.args.map((a) => fill(a, secrets, where));
    for (const key of Object.keys(server.env)) server.env[key] = fill(server.env[key]!, secrets, where);
  }
  return server;
}
