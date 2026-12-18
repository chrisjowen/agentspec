import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { contentFile } from './content.ts';
import type { Declarations } from './declarations.ts';
import type { Diagnostic } from './diagnostics.ts';
import { isObject, pointer } from './locations.ts';
import { resolvePinned } from './lock.ts';
import { parseReference } from './reference.ts';
import { ResolveError } from './resolver.ts';
import { validateDocument, type ValidateOptions } from './validate.ts';
import { parseYaml } from './yaml.ts';

/** One name in a file's effective set: whether it may be missing, and every part that uses it, through members and sub-agents. */
export interface EffectiveEntry {
  optional: boolean;
  users: string[];
  /** Environment values only: the default, when every user gives the same one. */
  default?: string;
}

/** What a host must provision for an agent or crew file: its own secrets and environment plus every member's, template's and sub-agent's (§10.1). */
export interface EffectiveSet {
  /** False when the file, or a member or sub-agent file, has no `secrets` block, so part of the set was derived from placeholders. */
  declared: boolean;
  secrets: Record<string, EffectiveEntry>;
  environment: Record<string, EffectiveEntry>;
  /** Problems that stopped a file from being read: the set is then incomplete. */
  diagnostics: Diagnostic[];
}

function merge(into: Record<string, EffectiveEntry>, name: string, entry: EffectiveEntry, prefix: string): void {
  const users = entry.users.map((u) => `${prefix}${u}`);
  const existing = into[name];
  if (!existing) {
    into[name] = { ...entry, users };
    return;
  }
  existing.optional &&= entry.optional;
  existing.users = [...new Set([...existing.users, ...users])].sort();
  if (existing.default !== entry.default) delete existing.default;
}

function add(set: EffectiveSet, declarations: Declarations | undefined, prefix: string): void {
  if (!declarations) return;
  set.declared &&= declarations.declared;
  for (const [name, s] of Object.entries(declarations.secrets)) merge(set.secrets, name, { optional: s.optional, users: s.users }, prefix);
  for (const [name, e] of Object.entries(declarations.environment)) {
    merge(set.environment, name, { optional: e.default !== undefined, users: e.users, ...(e.default !== undefined ? { default: e.default } : {}) }, prefix);
  }
}

/** Where a document references other agent files that bring secrets of their own: sub-agent tools, members and templates. */
function agentSites(doc: Record<string, unknown>): { part: string; at: string; raw: string }[] {
  const sites: { part: string; at: string; raw: string }[] = [];
  if (doc.spec === 'crew/v1' || doc.spec === 'crew/v2') {
    for (const section of ['members', 'templates']) {
      const entries = doc[section];
      if (!isObject(entries)) continue;
      for (const [name, entry] of Object.entries(entries)) {
        if (isObject(entry) && typeof entry.agent === 'string') sites.push({ part: `${section}.${name}`, at: pointer([section, name, 'agent']), raw: entry.agent });
      }
    }
  } else if (isObject(doc.tools)) {
    for (const [name, tool] of Object.entries(doc.tools)) {
      if (isObject(tool) && typeof tool.ref === 'string') sites.push({ part: `tools.${name}`, at: pointer(['tools', name, 'ref']), raw: tool.ref });
    }
  }
  return sites;
}

/**
 * The effective secret and environment set of an agent or crew file on disk: its own, plus
 * every member's, template's and sub-agent's, each user named through the part that brings it
 * in (`members.lead > mcp.github`). `crewcompose secrets` prints it for provisioning.
 */
export async function effectiveSet(path: string, options: Omit<ValidateOptions, 'baseDir'> = {}): Promise<EffectiveSet> {
  const set: EffectiveSet = { declared: true, secrets: {}, environment: {}, diagnostics: [] };
  await visit(set, await readFile(path, 'utf8'), dirname(resolve(path)), '', options, new Set([resolve(path)]));
  return set;
}

async function visit(set: EffectiveSet, text: string, baseDir: string | undefined, prefix: string, options: Omit<ValidateOptions, 'baseDir'>, seen: Set<string>): Promise<void> {
  const parsed = parseYaml(text);
  if (parsed.diagnostics.length > 0 || !isObject(parsed.value)) {
    set.diagnostics.push(...parsed.diagnostics.map((d) => ({ ...d, message: `${prefix}${d.message}` })));
    return;
  }
  const doc = parsed.value;
  const result = await validateDocument(doc, { ...options, baseDir, lock: prefix === '' ? options.lock : undefined });
  set.diagnostics.push(...result.diagnostics.map((d) => ({ ...d, message: `${prefix}${d.message}` })));
  add(set, result.declarations, prefix);
  for (const site of agentSites(doc)) {
    const ref = parseReference(site.raw, site.part.startsWith('tools.') ? { fileOnly: true } : { kind: 'agent' });
    if (!ref.ok) continue;
    const child = `${prefix}${site.part} > `;
    try {
      if (ref.ref.scheme === 'file') {
        if (baseDir === undefined) continue;
        const file = resolve(baseDir, ref.ref.path);
        if (seen.has(file)) continue;
        await visit(set, await readFile(file, 'utf8'), dirname(file), child, options, new Set([...seen, file]));
      } else {
        const resolved = await resolvePinned(ref.ref, { registry: options.registry }, undefined);
        const config = contentFile(resolved.content, 'config.yaml');
        if (config) await visit(set, new TextDecoder().decode(config), undefined, child, options, seen);
      }
    } catch (error) {
      if (!(error instanceof ResolveError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      set.diagnostics.push({ code: 'reference-unresolved', pointer: site.at, message: `${prefix}${(error as Error).message}` });
    }
  }
}
