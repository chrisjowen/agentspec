import { BindingError } from './errors.ts';
import type { Needs, SecretResolver } from './preflight.ts';
import type { ResolvedAgent } from './types.ts';

export type { SecretResolver } from './preflight.ts';

const SECRET = /\$\{secret:([A-Z][A-Z0-9_]*)\}/g;
const ENV = /\$\{env:([A-Z][A-Z0-9_]*)\}/g;

/**
 * Fill every `${secret:NAME}` and `${env:NAME}` placeholder in the strings of a JSON value (a
 * memory or knowledge source's `with:`), the same two placeholder kinds `preflight.fill` fills
 * for MCP servers and remote agent tools.
 */
export function fillDeep<T>(value: T, needs: Pick<Needs, 'secrets'> & Partial<Needs>, where: string, defaults: ResolvedAgent['environment'] = {}): T {
  if (typeof value === 'string') {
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
      }) as T;
  }
  if (Array.isArray(value)) return value.map((item) => fillDeep(item, needs, where, defaults)) as T;
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillDeep(item, needs, where, defaults)])) as T;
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
