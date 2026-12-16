import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** The UTC day a time falls on, as `YYYY-MM-DD`. */
export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

interface Saved {
  day: string;
  spentUsd: number;
}

/**
 * The site-wide daily spend: the playground's one hard money limit. Once a UTC day's spend
 * reaches the cap, the metering proxy refuses every model call until the next day. The
 * total is written to `path` after each call, so a restart does not forget it.
 */
export class Ledger {
  readonly capUsd: number;
  readonly #path: string | undefined;
  readonly #now: () => number;
  #day: string;
  #spent: number;

  constructor(options: { capUsd: number; path?: string | undefined; now?: () => number }) {
    this.capUsd = options.capUsd;
    this.#path = options.path;
    this.#now = options.now ?? Date.now;
    this.#day = utcDay(this.#now());
    this.#spent = 0;
    if (this.#path) {
      try {
        const saved = JSON.parse(readFileSync(this.#path, 'utf8')) as Partial<Saved>;
        if (saved.day === this.#day && typeof saved.spentUsd === 'number' && Number.isFinite(saved.spentUsd)) this.#spent = saved.spentUsd;
      } catch {
        // No ledger yet: today starts at zero.
      }
    }
  }

  #roll(): void {
    const day = utcDay(this.#now());
    if (day !== this.#day) {
      this.#day = day;
      this.#spent = 0;
    }
  }

  /** What today has cost so far, in USD. */
  get spentUsd(): number {
    this.#roll();
    return this.#spent;
  }

  /** True while today's spend is under the cap. */
  get open(): boolean {
    return this.spentUsd < this.capUsd;
  }

  /** Add one call's cost. */
  record(usd: number): void {
    if (!(usd > 0)) return;
    this.#roll();
    this.#spent += usd;
    this.#save();
  }

  #save(): void {
    if (!this.#path) return;
    try {
      mkdirSync(dirname(this.#path), { recursive: true });
      const temp = `${this.#path}.tmp`;
      writeFileSync(temp, JSON.stringify({ day: this.#day, spentUsd: this.#spent } satisfies Saved));
      renameSync(temp, this.#path);
    } catch (error) {
      console.error(`ledger: cannot save ${this.#path}: ${(error as Error).message}`);
    }
  }
}
