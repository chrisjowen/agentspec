/**
 * Catalogue metadata (agent/v1 §3.1) as the playground page shows it: the display title, tags,
 * maturity and icon of the agent or crew, and its starter prompts as one-click turns.
 *
 * The runner answers /check and POST /sessions with a `catalogue` (playground/src/catalogue.ts);
 * until it does, the page reads the same view from the entry file it is editing. Nothing here
 * changes what runs: a starter prompt is sent as an ordinary user turn, `{ starter: id | index }`.
 */

/** A starter prompt in one locale, as the runner sends it. */
export interface StarterView {
  /** Its place in `metadata.starter_prompts`; a turn may name a starter by this or by `id`. */
  index: number;
  id?: string;
  label: string;
  prompt: string;
  /** Values for the agent's params, which apply when its session starts. */
  params?: Record<string, unknown>;
}

/** The runner's `catalogue` field: the entry's metadata, ready to show. */
export interface Catalogue {
  name: string;
  /** `metadata.title`, else `name`. */
  title: string;
  description?: string;
  locale: string;
  tags: string[];
  maturity?: 'experimental' | 'beta' | 'stable' | 'deprecated';
  owner?: { name: string; url?: string; email?: string };
  license?: string;
  links?: Record<string, string>;
  /** `{ url }` for an `https://` icon, `{ file }` for a `file:` icon: its path in the file set. */
  icon?: { url: string } | { file: string };
  starterPrompts: StarterView[];
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const MATURITY = new Set(['experimental', 'beta', 'stable', 'deprecated']);
const LOCALE = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/;

/** The browser's language as a locale the runner accepts, or nothing. */
export function pageLocale(language: string | undefined): string | undefined {
  return typeof language === 'string' && LOCALE.test(language) ? language : undefined;
}

/** A localised catalogue string in one locale: that locale when the map has it, else the default. */
export function localized(value: unknown, locale: string | undefined, defaultLocale: string): string | undefined {
  if (typeof value === 'string') return value;
  if (!isObject(value)) return undefined;
  const pick = (key: string | undefined) => (key !== undefined && typeof value[key] === 'string' ? (value[key] as string) : undefined);
  return pick(locale) ?? pick(defaultLocale);
}

/** A `/`-separated path joined and normalised (`.` and `..` resolved), as the runner does. */
function joinPath(dir: string, path: string): string {
  const out: string[] = [];
  for (const segment of [...dir.split('/'), ...path.split('/')]) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') out.pop();
    else out.push(segment);
  }
  return out.join('/');
}

function iconOf(icon: unknown, entry: string): Catalogue['icon'] {
  if (typeof icon !== 'string') return undefined;
  if (icon.startsWith('https://')) return { url: icon };
  if (icon.startsWith('file:')) return { file: joinPath(entry.includes('/') ? entry.slice(0, entry.lastIndexOf('/')) : '', icon.slice('file:'.length)) };
  return undefined;
}

function ownerOf(owner: unknown): Catalogue['owner'] {
  if (!isObject(owner) || typeof owner.name !== 'string') return undefined;
  return {
    name: owner.name,
    ...(typeof owner.url === 'string' ? { url: owner.url } : {}),
    ...(typeof owner.email === 'string' ? { email: owner.email } : {}),
  };
}

function linksOf(links: unknown): Catalogue['links'] {
  if (!isObject(links)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(links)) if (typeof value === 'string') out[key] = value;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The catalogue view of the entry document the page is editing, for before the runner has
 * answered (or while it is away). The same rules as the runner's: localised strings in `locale`,
 * else `default_locale`, and the title falling back to `name`.
 */
export function catalogueOf(doc: unknown, entry: string, locale?: string): Catalogue | undefined {
  if (!isObject(doc) || typeof doc.name !== 'string') return undefined;
  const m = isObject(doc.metadata) ? doc.metadata : {};
  const defaultLocale = typeof m.default_locale === 'string' ? m.default_locale : 'en';
  const icon = iconOf(m.icon, entry);
  const owner = ownerOf(m.owner);
  const links = linksOf(m.links);
  const starters = Array.isArray(m.starter_prompts) ? m.starter_prompts : [];
  return {
    name: doc.name,
    title: localized(m.title, locale, defaultLocale) ?? doc.name,
    ...(typeof doc.description === 'string' ? { description: doc.description } : {}),
    locale: locale ?? defaultLocale,
    tags: Array.isArray(m.tags) ? m.tags.filter((t): t is string => typeof t === 'string') : [],
    ...(typeof m.maturity === 'string' && MATURITY.has(m.maturity) ? { maturity: m.maturity as NonNullable<Catalogue['maturity']> } : {}),
    ...(owner ? { owner } : {}),
    ...(typeof m.license === 'string' ? { license: m.license } : {}),
    ...(links ? { links } : {}),
    ...(icon ? { icon } : {}),
    starterPrompts: starters.flatMap((s: unknown, index) => {
      if (!isObject(s)) return [];
      const label = localized(s.label, locale, defaultLocale);
      const prompt = localized(s.prompt, locale, defaultLocale);
      if (label === undefined || prompt === undefined) return [];
      return [{ index, ...(typeof s.id === 'string' ? { id: s.id } : {}), label, prompt, ...(isObject(s.params) ? { params: s.params } : {}) }];
    }),
  };
}

/**
 * Where the page loads an icon from: an `https://` icon as it is, and a `file:` icon from the
 * page's own copy of that file. Only an SVG in the file set can be shown (it is text; the runner
 * has already refused one that is not safe to render), as a `data:` URL for an `<img>`, which
 * never runs scripts. Anything else has no icon.
 */
export function iconSrc(icon: Catalogue['icon'], files: Record<string, string>): string | undefined {
  if (!icon) return undefined;
  if ('url' in icon) return /^https:\/\/[^\s"'<>]+$/.test(icon.url) ? icon.url : undefined;
  const text = files[icon.file];
  if (text === undefined || !/\.svg$/i.test(icon.file)) return undefined;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`;
}

/** The body of a turn that sends a starter prompt: by its `id`, else its index. */
export function starterTurn(starter: StarterView): { starter: string | number } {
  return { starter: starter.id ?? starter.index };
}

/**
 * Whether a starter prompt needs a new session first. Its `params` are the agent's params for
 * the session, so they apply only on a session's first turn; the runner refuses (409) a starter
 * with params once the session has started.
 */
export function needsNewSession(starter: StarterView, sessionStarted: boolean): boolean {
  return sessionStarted && starter.params !== undefined;
}
