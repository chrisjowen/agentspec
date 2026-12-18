import type { Diagnostic } from './diagnostics.ts';
import type { HandlerCatalog } from './handlers.ts';
import { CORE_KEYS, handlerSites, isObject, pointer } from './locations.ts';

/** A well-formed `${secret:NAME}` placeholder. */
export const SECRET_REF = /\$\{secret:([A-Z][A-Z0-9_]*)\}/g;
/** A well-formed `${env:NAME}` placeholder. */
export const ENV_REF = /\$\{env:([A-Z][A-Z0-9_]*)\}/g;

/** The secrets and environment values a file needs, each with the parts that use it. */
export interface Declarations {
  /** True when the file has a `secrets` block; otherwise the set is derived from its placeholders and the file is "undeclared". */
  declared: boolean;
  /** `usedBy` is present only when the entry's own `used_by` was written, listing exactly what it named. */
  secrets: Record<string, { optional: boolean; users: string[]; usedBy?: string[] }>;
  environment: Record<string, { default?: string; users: string[] }>;
}

const isCrew = (doc: Record<string, unknown>) => doc.spec === 'crew/v1' || doc.spec === 'crew/v2';
const CORE: ReadonlySet<string> = new Set(CORE_KEYS);
const CREW_PARTS = ['members', 'templates', 'commands'];

/** The part a string at `path` belongs to: `mcp.<server>`, `tools.<tool>`, `handlers.<handler>`, `extensions.<block>`, `members.<member>`, `templates.<template>` or `commands.<command>`. */
function partAt(doc: Record<string, unknown>, path: (string | number)[]): string | undefined {
  const [section, name, index] = path;
  if (typeof section !== 'string') return undefined;
  const crew = isCrew(doc);
  if ((section === 'hooks' || section === 'guards') && typeof name === 'string' && typeof index === 'number') {
    const entries = isObject(doc[section]) ? (doc[section] as Record<string, unknown>)[name] : undefined;
    const entry = Array.isArray(entries) ? entries[index] : undefined;
    return isObject(entry) && typeof entry.handler === 'string' ? `handlers.${entry.handler}` : undefined;
  }
  const named = crew ? CREW_PARTS : ['mcp', 'tools'];
  if (named.includes(section) && typeof name === 'string') return `${section}.${name}`;
  if (!crew && !CORE.has(section)) return `extensions.${section}`;
  return undefined;
}

/** Whether a `used_by` entry names a part the file has. */
function partExists(doc: Record<string, unknown>, part: string): boolean {
  const dot = part.indexOf('.');
  const section = part.slice(0, dot);
  const name = part.slice(dot + 1);
  if (section === 'handlers') return handlerSites(doc).some((site) => site.handler === name);
  if (section === 'extensions') return !isCrew(doc) && !CORE.has(name) && Object.hasOwn(doc, name);
  if (isCrew(doc) ? CREW_PARTS.includes(section) : section === 'mcp' || section === 'tools') {
    const entries = doc[section];
    return isObject(entries) && Object.hasOwn(entries, name);
  }
  return false;
}

interface Uses {
  /** The parts that use the name, for `used_by`. */
  parts: Set<string>;
  /** Top-level blocks that use it outside any part (a crew pattern's block, say). */
  blocks: Set<string>;
  pointers: string[];
}

/** Every well-formed placeholder of one kind, by name, with the parts and pointers that use it. */
function placeholderUses(doc: Record<string, unknown>, pattern: RegExp): Map<string, Uses> {
  const uses = new Map<string, Uses>();
  const visit = (value: unknown, path: (string | number)[]): void => {
    if (typeof value === 'string') {
      for (const match of value.matchAll(pattern)) {
        const name = match[1]!;
        const use = uses.get(name) ?? { parts: new Set<string>(), blocks: new Set<string>(), pointers: [] };
        const part = partAt(doc, path);
        if (part) use.parts.add(part);
        else use.blocks.add(String(path[0]));
        use.pointers.push(pointer(path));
        uses.set(name, use);
      }
    } else if (Array.isArray(value)) value.forEach((item, i) => visit(item, [...path, i]));
    else if (isObject(value)) for (const [key, item] of Object.entries(value)) visit(item, [...path, key]);
  };
  for (const [key, value] of Object.entries(doc)) if (key !== 'secrets' && key !== 'environment') visit(value, [key]);
  return uses;
}

/** Check that `used_by` names parts that exist and lists every part a placeholder shows uses the value. */
function checkUsedBy(doc: Record<string, unknown>, at: (string | number)[], usedBy: unknown, derived: Set<string>, add: (d: Diagnostic) => void): string[] {
  if (!Array.isArray(usedBy)) return [];
  const listed = usedBy.filter((p): p is string => typeof p === 'string');
  listed.forEach((part, i) => {
    if (!partExists(doc, part)) add({ code: 'used-by', pointer: pointer([...at, 'used_by', i]), message: `used_by names "${part}", which this file does not have` });
  });
  for (const part of derived) {
    if (!listed.includes(part)) add({ code: 'used-by', pointer: pointer([...at, 'used_by']), message: `${part} also uses ${String(at[1])}; list it in used_by` });
  }
  return listed;
}

/**
 * Check a file's `secrets` and `environment` declarations (agent/v1 §10.1, §10.2) and work out
 * the set of names it needs. With a `secrets` block every `${secret:NAME}` and every secret a
 * catalogued handler needs must be declared, and every declared secret used; `${env:NAME}` must
 * always be declared under `environment`.
 */
export function checkDeclarations(doc: unknown, catalog?: HandlerCatalog): { declarations: Declarations; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const add = (d: Diagnostic) => diagnostics.push(d);
  const declarations: Declarations = { declared: false, secrets: {}, environment: {} };
  if (!isObject(doc)) return { declarations, diagnostics };

  const secretUses = placeholderUses(doc, SECRET_REF);
  const handlerNeeds: { name: string; part: string; pointer: string }[] = [];
  if (catalog) {
    for (const site of handlerSites(doc)) {
      const info = Object.hasOwn(catalog, site.handler) ? catalog[site.handler] : undefined;
      for (const name of info?.secrets ?? []) handlerNeeds.push({ name, part: `handlers.${site.handler}`, pointer: `${site.pointer}/handler` });
    }
  }
  const derived = new Map<string, Set<string>>();
  for (const [name, use] of secretUses) derived.set(name, new Set(use.parts));
  for (const need of handlerNeeds) derived.set(need.name, new Set([...(derived.get(need.name) ?? []), need.part]));

  const declared = isObject(doc.secrets) ? doc.secrets : undefined;
  if (declared) {
    declarations.declared = true;
    for (const [name, use] of secretUses) {
      if (Object.hasOwn(declared, name)) continue;
      for (const ptr of new Set(use.pointers)) add({ code: 'undeclared-secret', pointer: ptr, message: `secret ${name} is not declared under secrets` });
    }
    for (const need of handlerNeeds) {
      if (!Object.hasOwn(declared, need.name)) add({ code: 'undeclared-secret', pointer: need.pointer, message: `handler "${need.part.slice(9)}" needs secret ${need.name}, which is not declared under secrets` });
    }
    for (const [name, entry] of Object.entries(declared)) {
      if (!isObject(entry)) continue;
      const parts = derived.get(name) ?? new Set<string>();
      const listed = checkUsedBy(doc, ['secrets', name], entry.used_by, parts, add);
      const users = [...new Set([...parts, ...listed, ...(secretUses.get(name)?.blocks ?? [])])].sort();
      if (users.length === 0) add({ code: 'unused-secret', pointer: pointer(['secrets', name]), message: `secret ${name} is used by nothing; remove it, or say what uses it in used_by` });
      declarations.secrets[name] = { optional: entry.optional === true, users, ...(Array.isArray(entry.used_by) ? { usedBy: listed } : {}) };
    }
  } else {
    for (const [name, parts] of derived) {
      declarations.secrets[name] = { optional: false, users: [...new Set([...parts, ...(secretUses.get(name)?.blocks ?? [])])].sort() };
    }
  }

  const environment = isObject(doc.environment) ? doc.environment : {};
  const envUses = placeholderUses(doc, ENV_REF);
  for (const [name, use] of envUses) {
    if (Object.hasOwn(environment, name)) continue;
    for (const ptr of new Set(use.pointers)) add({ code: 'undeclared-environment', pointer: ptr, message: `environment value ${name} is not declared under environment` });
  }
  for (const [name, entry] of Object.entries(environment)) {
    if (!isObject(entry)) continue;
    const parts = envUses.get(name)?.parts ?? new Set<string>();
    const listed = checkUsedBy(doc, ['environment', name], entry.used_by, parts, add);
    const value: { default?: string; users: string[] } = { users: [...new Set([...parts, ...listed, ...(envUses.get(name)?.blocks ?? [])])].sort() };
    if (typeof entry.default === 'string') value.default = entry.default;
    declarations.environment[name] = value;
  }
  return { declarations, diagnostics };
}
