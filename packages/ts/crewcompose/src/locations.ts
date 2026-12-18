import type { ParseReferenceOptions } from './reference.ts';

/** The fixed top-level keys of agent/v1. */
export const CORE_KEYS = [
  'spec',
  'name',
  'version',
  'description',
  'extensions',
  'prompt',
  'prompt_ref',
  'model',
  'io',
  'params',
  'tools',
  'mcp',
  'skills',
  'hooks',
  'guards',
  'memory',
  'knowledge',
  'session',
  'metadata',
  'evals',
  'limits',
  'workspace',
  'secrets',
  'environment',
  'output',
] as const;

/** Hook and guard events defined by agent/v1. Extensions may add more. */
export const CORE_EVENTS = [
  'on_session_start',
  'before_turn',
  'after_turn',
  'before_tool_call',
  'after_tool_call',
  'before_response',
  'on_session_end',
  'before_memory_write',
  'after_recall',
  'on_memory_forget',
  'on_limit',
  'on_model_switch',
  'before_compaction',
  'after_compaction',
] as const;

/** Events a guard cannot attach to: a deletion the person asked for fires these as hooks only. */
export const HOOK_ONLY_EVENTS = ['on_memory_forget'] as const;

/** The fixed top-level keys of crew/v1. */
export const CREW_KEYS = ['spec', 'name', 'version', 'description', 'pattern', 'members', 'outcome', 'limits', 'session', 'hooks', 'guards', 'metadata', 'evals', 'secrets', 'environment'] as const;

/** Hook and guard events defined by crew/v1. Patterns may add more. */
export const CREW_EVENTS = ['on_crew_start', 'before_message', 'after_message', 'on_round_end', 'before_vote', 'on_crew_end'] as const;

/** The fixed top-level keys of crew/v2. */
export const CREW_V2_KEYS = [
  'spec',
  'name',
  'version',
  'description',
  'pattern',
  'params',
  'members',
  'templates',
  'triggers',
  'commands',
  'workflows',
  'state',
  'session',
  'limits',
  'hooks',
  'guards',
  'metadata',
  'evals',
  'secrets',
  'environment',
] as const;

/** Hook and guard events defined by crew/v2: crew/v1's, plus triggers, workflows, stages, commands and gates. Patterns may add more. */
export const CREW_V2_EVENTS = [
  ...CREW_EVENTS,
  'on_trigger',
  'on_workflow_start',
  'on_stage_start',
  'on_stage_end',
  'before_command',
  'after_command',
  'on_gate',
  'on_workflow_end',
] as const;

export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** JSON Pointer (RFC 6901) for a path of keys and indexes. */
export function pointer(path: readonly (string | number)[]): string {
  return path.map((p) => `/${String(p).replaceAll('~', '~0').replaceAll('/', '~1')}`).join('');
}

/** Path segments of a JSON Pointer. */
export function pointerPath(ptr: string): string[] {
  if (ptr === '') return [];
  return ptr
    .slice(1)
    .split('/')
    .map((p) => p.replaceAll('~1', '/').replaceAll('~0', '~'));
}

/** A string in an agent document that the spec defines as a reference. */
export interface ReferenceSite {
  pointer: string;
  raw: unknown;
  options: ParseReferenceOptions;
}

/**
 * Every reference site in an agent or crew document (by its `spec`), in document order.
 * Non-string values are included so callers can report them.
 */
export function referenceSites(doc: unknown): ReferenceSite[] {
  const sites: ReferenceSite[] = [];
  if (!isObject(doc)) return sites;
  if (doc.spec === 'crew/v1') return crewReferenceSites(doc);
  if (doc.spec === 'crew/v2') return crewV2ReferenceSites(doc);
  const add = (path: (string | number)[], raw: unknown, options: ParseReferenceOptions) => {
    sites.push({ pointer: pointer(path), raw, options });
  };

  if (Array.isArray(doc.extensions)) {
    doc.extensions.forEach((raw, i) => add(['extensions', i], raw, { kind: 'ext', allowBare: true }));
  }
  if ('prompt_ref' in doc) add(['prompt_ref'], doc.prompt_ref, { kind: 'prompts' });
  if (isObject(doc.output) && 'schema_ref' in doc.output) add(['output', 'schema_ref'], doc.output.schema_ref, { kind: 'schemas' });
  if (Array.isArray(doc.skills)) {
    doc.skills.forEach((raw, i) => {
      // A skill is a reference, or { ref, when }.
      if (isObject(raw) && 'ref' in raw) add(['skills', i, 'ref'], raw.ref, { kind: 'skills' });
      else add(['skills', i], raw, { kind: 'skills' });
    });
  }
  if (isObject(doc.tools)) {
    for (const [name, tool] of Object.entries(doc.tools)) {
      if (!isObject(tool)) continue;
      if ('use' in tool) add(['tools', name, 'use'], tool.use, { kind: 'toolsets' });
      else if (tool.type === 'agent' && 'ref' in tool) add(['tools', name, 'ref'], tool.ref, { fileOnly: true });
    }
  }
  if (isObject(doc.mcp)) {
    for (const [name, server] of Object.entries(doc.mcp)) {
      if (isObject(server) && 'ref' in server) add(['mcp', name, 'ref'], server.ref, { kind: 'mcp' });
    }
  }
  if (isObject(doc.knowledge)) {
    for (const [name, source] of Object.entries(doc.knowledge)) {
      if (isObject(source) && 'use' in source) add(['knowledge', name, 'use'], source.use, { kind: 'knowledge' });
    }
  }
  if (isObject(doc.guards)) {
    for (const [event, entries] of Object.entries(doc.guards)) {
      if (!Array.isArray(entries)) continue;
      entries.forEach((entry, i) => {
        if (isObject(entry) && 'use' in entry) add(['guards', event, i, 'use'], entry.use, { kind: 'guardsets' });
      });
    }
  }
  sites.push(...iconSites(doc));
  return sites;
}

/** A `file:` icon in `metadata` (agent/v1 §3.1.1): a reference like any other, so it is contained, hashed and locked. An `https://` icon is not a reference. */
function iconSites(doc: JsonObject): ReferenceSite[] {
  const icon = isObject(doc.metadata) ? doc.metadata.icon : undefined;
  return typeof icon === 'string' && icon.startsWith('file:') ? [{ pointer: '/metadata/icon', raw: icon, options: { fileOnly: true } }] : [];
}

/** The eval suites a file names in `evals` (EVALS_SPEC.md §1). Not reference sites of the file: runtimes ignore them and its lock does not list them. */
export function evalsSites(doc: unknown): ReferenceSite[] {
  if (!isObject(doc) || !Array.isArray(doc.evals)) return [];
  return doc.evals.map((raw, i) => ({ pointer: pointer(['evals', i]), raw, options: { kind: 'evals' } }));
}

/** Every reference site in a crew document: its pattern and its members' agent files. */
export function crewReferenceSites(doc: unknown): ReferenceSite[] {
  const sites: ReferenceSite[] = [];
  if (!isObject(doc)) return sites;
  if ('pattern' in doc) sites.push({ pointer: '/pattern', raw: doc.pattern, options: { kind: 'pattern', allowBare: true } });
  if (isObject(doc.members)) {
    for (const [name, member] of Object.entries(doc.members)) {
      if (isObject(member) && 'agent' in member) sites.push({ pointer: pointer(['members', name, 'agent']), raw: member.agent, options: { kind: 'agent' } });
    }
  }
  sites.push(...iconSites(doc));
  return sites;
}

/** Every reference site in a crew/v2 document: its pattern, and its members' and templates' agent files. */
export function crewV2ReferenceSites(doc: unknown): ReferenceSite[] {
  const sites = crewReferenceSites(doc);
  if (isObject(doc) && isObject(doc.templates)) {
    for (const [name, template] of Object.entries(doc.templates)) {
      if (isObject(template) && 'agent' in template) sites.push({ pointer: pointer(['templates', name, 'agent']), raw: template.agent, options: { kind: 'agent' } });
    }
  }
  return sites;
}

/** A hook or guard entry that names a handler. */
export interface HandlerSite {
  pointer: string;
  section: 'hooks' | 'guards';
  event: string;
  handler: string;
  with: unknown;
}

export function handlerSites(doc: unknown): HandlerSite[] {
  const sites: HandlerSite[] = [];
  if (!isObject(doc)) return sites;
  for (const section of ['hooks', 'guards'] as const) {
    const events = doc[section];
    if (!isObject(events)) continue;
    for (const [event, entries] of Object.entries(events)) {
      if (!Array.isArray(entries)) continue;
      entries.forEach((entry, i) => {
        if (isObject(entry) && typeof entry.handler === 'string') {
          sites.push({ pointer: pointer([section, event, i]), section, event, handler: entry.handler, with: entry.with });
        }
      });
    }
  }
  return sites;
}

/** Closest candidate within a small edit distance, for "did you mean" hints. */
export function suggest(word: string, candidates: Iterable<string>): string | undefined {
  let best: string | undefined;
  let bestDistance = Math.max(2, Math.floor(word.length / 3)) + 1;
  for (const candidate of candidates) {
    const d = editDistance(word, candidate);
    if (d < bestDistance) {
      best = candidate;
      bestDistance = d;
    }
  }
  return best;
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + cost);
    }
    previous = current;
  }
  return previous[b.length]!;
}
