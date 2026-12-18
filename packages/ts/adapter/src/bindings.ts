import { BindingError } from './errors.ts';
import type { SecretResolver } from './preflight.ts';

export type { SecretResolver } from './preflight.ts';

const PLACEHOLDER = /\$\{secret:([A-Z][A-Z0-9_]*)\}/g;

/** Fill every `${secret:NAME}` placeholder in the strings of a JSON value (a memory or knowledge source's `with:`). */
export function fillDeep<T>(value: T, secrets: SecretResolver, where: string): T {
  if (typeof value === 'string') {
    return value.replace(PLACEHOLDER, (_, name: string) => {
      const secret = secrets(name);
      if (secret === undefined) throw new BindingError(`secret ${name} (used by ${where}) is not available`);
      return secret;
    }) as T;
  }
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
