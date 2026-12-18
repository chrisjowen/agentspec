import { posix } from 'node:path';
import { localize, type Metadata } from '@crewcompose/adapter';
import { RequestError } from './sandbox.ts';

/** A starter prompt as the page shows it: its label and prompt in one locale. */
export interface StarterView {
  /** Its place in `metadata.starter_prompts`; a turn may name a starter by this or by `id`. */
  index: number;
  id?: string;
  label: string;
  prompt: string;
  /** Values for the agent's params, applied when the agent's session starts (agent/v1 §3.1.2). */
  params?: Record<string, unknown>;
}

/**
 * An agent's or crew's catalogue metadata (agent/v1 §3.1), ready to show: localised strings in
 * the page's locale (else `default_locale`), and the display title falling back to `name`. It is
 * presentation only; nothing here changes what runs.
 */
export interface Catalogue {
  name: string;
  /** `metadata.title`, else `name`. */
  title: string;
  description?: string;
  locale: string;
  tags: string[];
  maturity?: NonNullable<Metadata['maturity']>;
  owner?: NonNullable<Metadata['owner']>;
  license?: string;
  links?: NonNullable<Metadata['links']>;
  /**
   * `{ url }` for an `https://` icon, which the runner never fetches (the page may show it), or
   * `{ file }` for a `file:` icon: its path in the file set the page sent, so the page shows its
   * own copy.
   */
  icon?: { url: string } | { file: string };
  starterPrompts: StarterView[];
}

const LOCALE = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/;

/** A requested locale, checked: a BCP 47-shaped tag, or nothing. */
export function checkLocale(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !LOCALE.test(value)) throw new RequestError('locale must be a BCP 47 language tag, such as en or pt-BR');
  return value;
}

/**
 * The catalogue view of `metadata` for an agent or crew whose entry file is `entry` (a path in
 * the file set). Without metadata it is just the name: no tags, no starter prompts.
 */
export function catalogue(identity: { name: string; description?: string | undefined }, metadata: Metadata | undefined, entry: string, locale?: string): Catalogue {
  const m: Metadata = metadata ?? {};
  const defaultLocale = typeof m.default_locale === 'string' ? m.default_locale : 'en';
  const text = (value: Metadata['title']) => (typeof value === 'string' || (typeof value === 'object' && value !== null) ? localize(value, locale, defaultLocale) : undefined);
  const icon = iconOf(m.icon, entry);
  const starters = Array.isArray(m.starter_prompts) ? m.starter_prompts : [];
  return {
    name: identity.name,
    title: text(m.title) ?? identity.name,
    ...(identity.description !== undefined ? { description: identity.description } : {}),
    locale: locale ?? defaultLocale,
    tags: Array.isArray(m.tags) ? m.tags.filter((t) => typeof t === 'string') : [],
    ...(m.maturity !== undefined ? { maturity: m.maturity } : {}),
    ...(m.owner !== undefined ? { owner: m.owner } : {}),
    ...(m.license !== undefined ? { license: m.license } : {}),
    ...(m.links !== undefined ? { links: m.links } : {}),
    ...(icon ? { icon } : {}),
    starterPrompts: starters.flatMap((s, index) => {
      const label = text(s?.label);
      const prompt = text(s?.prompt);
      if (label === undefined || prompt === undefined) return [];
      return [{ index, ...(s.id !== undefined ? { id: s.id } : {}), label, prompt, ...(s.params !== undefined ? { params: s.params } : {}) }];
    }),
  };
}

function iconOf(icon: unknown, entry: string): Catalogue['icon'] {
  if (typeof icon !== 'string') return undefined;
  if (icon.startsWith('https://')) return { url: icon };
  if (icon.startsWith('file:')) return { file: posix.normalize(posix.join(posix.dirname(entry), icon.slice('file:'.length))) };
  return undefined;
}

/** The starter prompt a turn names, by `id` or by index. */
export function findStarter(catalogue: Catalogue | undefined, ref: unknown): StarterView {
  const starters = catalogue?.starterPrompts ?? [];
  const found = typeof ref === 'number' ? starters.find((s) => s.index === ref) : typeof ref === 'string' ? starters.find((s) => s.id === ref) : undefined;
  if (!found) throw new RequestError(typeof ref === 'number' || typeof ref === 'string' ? `there is no starter prompt ${JSON.stringify(ref)}` : 'starter must be a starter prompt id or index');
  return found;
}
