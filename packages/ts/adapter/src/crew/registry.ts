import type { PatternStrategy } from './strategy.ts';

/** The npm package that, by convention, provides the strategy for pattern `id`: `@crewcompose/pattern-<id>`. */
export function patternPackage(id: string): string {
  return `@crewcompose/pattern-${id}`;
}

/** Strategies registered for the whole process, by a pattern package's `register` import or {@link registerPattern}. */
const registered = new Map<string, PatternStrategy>();

/**
 * Register a strategy for the whole process: every discovering registry ({@link standardPatterns},
 * the default of `createCrew`) finds it. `import '@crewcompose/pattern-<id>/register'` calls this.
 */
export function registerPattern(strategy: PatternStrategy): void {
  registered.set(`${strategy.id}@${strategy.major}`, strategy);
}

/**
 * Import a pattern's package by the naming convention. Resolves to undefined when the
 * package is not installed; any other failure (a broken package) is thrown.
 */
export async function importPatternPackage(id: string): Promise<Record<string, unknown> | undefined> {
  const name = patternPackage(id);
  try {
    return (await import(name)) as Record<string, unknown>;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if ((code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') && String((error as Error).message).includes(name)) return undefined;
    throw error;
  }
}

const isStrategy = (value: unknown): value is PatternStrategy =>
  typeof value === 'object' && value !== null && typeof (value as PatternStrategy).id === 'string' && typeof (value as PatternStrategy).run === 'function';

export interface PatternRegistryOptions {
  /**
   * Also find strategies registered for the whole process and in installed pattern packages
   * (`@crewcompose/pattern-<id>`, its `pattern` export). Default false: only what is registered here.
   */
  discover?: boolean;
}

/** The pattern strategies a host provides, by id and major version. */
export class PatternRegistry {
  readonly #strategies = new Map<string, PatternStrategy>();
  readonly #discover: boolean;

  constructor(options: PatternRegistryOptions = {}) {
    this.#discover = options.discover ?? false;
  }

  register(strategy: PatternStrategy): this {
    this.#strategies.set(`${strategy.id}@${strategy.major}`, strategy);
    return this;
  }

  /** A strategy registered here (or, when discovering, for the whole process). */
  get(id: string, major: number): PatternStrategy | undefined {
    const key = `${id}@${major}`;
    return this.#strategies.get(key) ?? (this.#discover ? registered.get(key) : undefined);
  }

  /** {@link get}, then, when discovering, the installed pattern package. */
  async resolve(id: string, major: number): Promise<PatternStrategy | undefined> {
    const known = this.get(id, major);
    if (known || !this.#discover) return known;
    const module = await importPatternPackage(id);
    const found = [module?.pattern, ...(Array.isArray(module?.patterns) ? module.patterns : [])].filter(isStrategy).find((s) => s.id === id && s.major === major);
    if (found) this.register(found);
    return found;
  }
}

/**
 * The registry `createCrew` uses by default: it discovers installed pattern packages, so
 * installing `@crewcompose/pattern-<id>` adds pattern `<id>`. Register your own on top of it.
 */
export function standardPatterns(): PatternRegistry {
  return new PatternRegistry({ discover: true });
}
