import { resolve } from 'node:path';
import { HttpRegistry, type SecretResolver } from './http-registry.ts';
import type { RegistryReference } from './reference.ts';
import { DirectoryRegistry, registryOf, ResolveError, type RegistryOptions, type RegistryResolver, type Resolved } from './resolver.ts';

export interface RegistryChainOptions extends RegistryOptions {
  /** Resolves registry names that have no resolver of their own; without one they are an error. */
  fallback?: RegistryResolver | undefined;
}

/**
 * Routes each registry reference to the resolver for its registry name, so one agent can pull
 * parts from several registries: `skills://acme/...` from Acme's server, `ext://crewcompose/...`
 * from a local directory. A bare reference resolves against `defaultRegistry`.
 */
export class RegistryChain implements RegistryResolver {
  readonly registries: Readonly<Record<string, RegistryResolver>>;
  readonly options: RegistryChainOptions;
  constructor(registries: Record<string, RegistryResolver>, options: RegistryChainOptions = {}) {
    this.registries = { ...registries };
    this.options = options;
  }

  async resolve(ref: RegistryReference): Promise<Resolved> {
    const registry = registryOf(ref, this.options);
    const resolver = Object.hasOwn(this.registries, registry) ? this.registries[registry] : this.options.fallback;
    if (!resolver) {
      const known = Object.keys(this.registries).sort().join(', ') || 'none';
      throw new ResolveError('unknown-registry', `${ref.raw}: no resolver is configured for registry "${registry}" (configured: ${known})`);
    }
    return resolver.resolve({ ...ref, registry });
  }
}

/**
 * A registry chain configuration, as written in a registries file:
 *
 * ```yaml
 * default: crewcompose
 * registries:
 *   crewcompose: { dir: ./registry }
 *   acme: { url: https://registry.acme.dev/, token: { secret: ACME_REGISTRY_TOKEN } }
 * ```
 *
 * A token is only ever named as a secret.
 */
export interface RegistriesConfig {
  default?: string;
  registries: Record<string, { dir: string } | { url: string; token?: { secret: string } }>;
}

export interface RegistryChainFromOptions {
  /** Directory that relative `dir` entries resolve against (the config file's directory). */
  baseDir?: string | undefined;
  secrets?: SecretResolver | undefined;
  cacheDir?: string | false | undefined;
}

const REGISTRY_NAME = /^[a-z0-9][a-z0-9.-]*$/;
const SECRET_NAME = /^[A-Z][A-Z0-9_]*$/;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Build a RegistryChain from a parsed registries file. Throws TypeError on a malformed one. */
export function registryChainFrom(config: unknown, options: RegistryChainFromOptions = {}): RegistryChain {
  if (!isRecord(config) || !isRecord(config.registries)) throw new TypeError('a registries file needs a `registries` map');
  const extra = Object.keys(config).filter((k) => k !== 'default' && k !== 'registries');
  if (extra.length > 0) throw new TypeError(`unknown key(s) in the registries file: ${extra.join(', ')}`);
  if (config.default !== undefined && (typeof config.default !== 'string' || !REGISTRY_NAME.test(config.default))) {
    throw new TypeError('`default` must be a registry name');
  }
  const registries: Record<string, RegistryResolver> = {};
  for (const [name, entry] of Object.entries(config.registries)) {
    const where = `registries.${name}`;
    if (!REGISTRY_NAME.test(name)) throw new TypeError(`${where}: "${name}" is not a registry name`);
    if (!isRecord(entry)) throw new TypeError(`${where} must be a map with \`dir\` or \`url\``);
    const keys = Object.keys(entry).sort().join(',');
    if (keys === 'dir' && typeof entry.dir === 'string') {
      registries[name] = new DirectoryRegistry(resolve(options.baseDir ?? '.', entry.dir));
    } else if ((keys === 'url' || keys === 'token,url') && typeof entry.url === 'string') {
      const token = entry.token;
      if (token !== undefined && !(isRecord(token) && Object.keys(token).join() === 'secret' && typeof token.secret === 'string' && SECRET_NAME.test(token.secret))) {
        throw new TypeError(`${where}.token must be { secret: NAME }; a token is never written literally`);
      }
      try {
        registries[name] = new HttpRegistry(entry.url, {
          ...(isRecord(token) ? { token: { secret: token.secret as string } } : {}),
          secrets: options.secrets,
          cacheDir: options.cacheDir,
        });
      } catch (error) {
        throw new TypeError(`${where}: ${(error as Error).message}`);
      }
    } else {
      throw new TypeError(`${where} must have either \`dir\` or \`url\` (with an optional \`token: { secret: NAME }\`)`);
    }
  }
  if (typeof config.default === 'string' && !Object.hasOwn(registries, config.default)) {
    throw new TypeError(`\`default\` names registry "${config.default}", which is not configured`);
  }
  return new RegistryChain(registries, typeof config.default === 'string' ? { defaultRegistry: config.default } : {});
}
