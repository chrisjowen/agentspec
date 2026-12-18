import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  limitCaps,
  parseLock,
  parseReference,
  parseYaml,
  resolvePinned,
  ResolveError,
  validateCrew,
  type Diagnostic,
  type HandlerCatalog,
  type Lock,
  type OutcomeKind,
  type RegistryResolver,
} from 'crewcompose';
import { AgentLoadError } from '../errors.ts';
import { handlerEntry, loadAgent, lockPathFor, parseDuration, remoteSpec, workspaceSpec } from '../load.ts';
import { sessionPolicy } from '../load-sources.ts';
import type { HandlerEntry, ResolvedAgent } from '../types.ts';
import type { LimitsSpec, MemberSpec, OutcomeSpec, ResolvedCrew } from './types.ts';

export interface LoadCrewOptions {
  /** Resolves registry references: the pattern, `agent://` members and their parts. */
  registry?: RegistryResolver | undefined;
  /** The handlers the host registers. Unknown handler names fail the load, in the crew and in every member. */
  handlers?: HandlerCatalog | undefined;
  /** The lock to hold references to. By default `crew.lock` next to `crew.yaml`; `false` ignores it. */
  lock?: Lock | false | undefined;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Load a crew file: validate it (schema, pattern, members, handlers, secrets), resolve its
 * pattern and load every local member's agent file, all held to the crew's lock.
 * Throws {@link AgentLoadError} with every problem when the crew cannot be loaded.
 */
export async function loadCrew(path: string, options: LoadCrewOptions = {}): Promise<ResolvedCrew> {
  const file = resolve(path);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    throw new AgentLoadError(file, [{ code: 'file-not-found', pointer: '', message: (error as Error).message }]);
  }
  const parsed = parseYaml(text);
  if (parsed.diagnostics.length > 0) throw new AgentLoadError(file, parsed.diagnostics);
  const locate = (diagnostics: Diagnostic[]) =>
    diagnostics.map((d) => {
      const pos = parsed.locate(d.pointer);
      return pos ? { ...d, line: pos.line, column: pos.column } : d;
    });

  let lock: Lock | undefined;
  if (options.lock !== false) {
    lock = options.lock;
    const lockPath = lockPathFor(file);
    if (lock === undefined && existsSync(lockPath)) {
      try {
        lock = parseLock(await readFile(lockPath, 'utf8'));
      } catch (error) {
        throw new AgentLoadError(file, [{ code: 'integrity-mismatch', pointer: '', message: `${lockPath}: ${(error as Error).message}` }]);
      }
    }
  }

  const doc = parsed.value;
  if (!isObject(doc) || doc.spec !== 'crew/v1') {
    throw new AgentLoadError(file, [{ code: 'schema', pointer: '/spec', message: 'not a crew/v1 file' }]);
  }
  const baseDir = dirname(file);
  const validation = await validateCrew(doc, { baseDir, registry: options.registry, handlers: options.handlers, lock, ignoreEvals: true });
  if (!validation.valid || !validation.pattern) throw new AgentLoadError(file, locate(validation.diagnostics));
  const pattern = validation.pattern;

  const diagnostics: Diagnostic[] = [];
  const members: MemberSpec[] = [];
  for (const [name, entry] of Object.entries(doc.members as Record<string, Json>)) {
    const overrides = isObject(entry.overrides) ? entry.overrides : {};
    const base = {
      name,
      ...(typeof entry.role === 'string' ? { role: entry.role } : {}),
      overrides: {
        visibility: (overrides.visibility as 'transcript' | 'own' | 'none' | undefined) ?? 'transcript',
        ...(typeof overrides.prompt_append === 'string' ? { promptAppend: overrides.prompt_append } : {}),
        ...(isObject(overrides.limits) ? { limits: Object.fromEntries(limitCaps(overrides.limits)) } : {}),
        ...(isObject(overrides.workspace) ? { workspace: workspaceSpec(overrides.workspace) } : {}),
      },
    };
    if (isObject(entry.remote)) {
      members.push({ ...base, kind: 'remote', description: typeof entry.description === 'string' ? entry.description : name, remote: remoteSpec(entry.remote) });
      continue;
    }
    const ref = String(entry.agent);
    const pointer = `/members/${name}/agent`;
    try {
      const agent = await loadMemberAgent(ref, baseDir, lock, options);
      members.push({
        ...base,
        kind: 'local',
        ref,
        agent,
        params: isObject(entry.params) ? entry.params : {},
        description: typeof entry.description === 'string' ? entry.description : (agent.description ?? name),
      });
    } catch (error) {
      if (error instanceof AgentLoadError) diagnostics.push({ code: 'reference-unresolved', pointer, message: error.message });
      else if (error instanceof ResolveError) {
        diagnostics.push({ code: error.code === 'integrity-mismatch' ? 'integrity-mismatch' : 'reference-unresolved', pointer, message: error.message });
      } else throw error;
    }
  }
  if (diagnostics.length > 0) throw new AgentLoadError(file, locate(diagnostics));

  const crew: ResolvedCrew = {
    path: file,
    name: String(doc.name),
    pattern,
    block: doc[pattern.block],
    members,
    outcome: outcomeSpec(doc.outcome, pattern.outcomes[0] ?? 'last'),
    limits: limitsSpec(doc.limits),
    hooks: handlerSection(doc.hooks, 'hooks'),
    guards: handlerSection(doc.guards, 'guards'),
    secretsDeclared: validation.declarations?.declared ?? false,
    secrets: validation.declarations?.secrets ?? {},
    environment: validation.declarations?.environment ?? {},
    events: ['on_crew_start', 'before_message', 'after_message', 'on_round_end', 'before_vote', 'on_crew_end', ...new Set([pattern, ...Object.values(validation.nested ?? {})].flatMap((p) => p.events))],
  };
  if (validation.nested) crew.nested = validation.nested;
  if (isObject(doc.session)) crew.session = sessionPolicy(doc.session);
  if (typeof doc.version === 'string') crew.version = doc.version;
  if (typeof doc.description === 'string') crew.description = doc.description;
  if (lock !== undefined) crew.lock = lock;
  return crew;
}

/** Load a member's agent file: `file:` from the crew's directory, `agent://` from the registry at its locked version. */
export async function loadMemberAgent(ref: string, baseDir: string, lock: Lock | undefined, options: LoadCrewOptions): Promise<ResolvedAgent> {
  const parsed = parseReference(ref, { kind: 'agent' });
  if (!parsed.ok) throw new ResolveError('not-found', parsed.message);
  if (parsed.ref.scheme === 'file') {
    return loadAgent(join(baseDir, parsed.ref.path), { registry: options.registry, handlers: options.handlers });
  }
  // A registry agent is a directory part with config.yaml (and its own config.lock, if it has one).
  const resolved = await resolvePinned(parsed.ref, { registry: options.registry }, lock);
  const dir = await mkdtemp(join(tmpdir(), 'crewcompose-agent-'));
  const files = resolved.content.type === 'tree' ? resolved.content.files : new Map([['config.yaml', resolved.content.data]]);
  if (!files.has('config.yaml')) throw new ResolveError('not-found', `${ref} has no config.yaml`);
  for (const [path, data] of files) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), data);
  }
  return loadAgent(join(dir, 'config.yaml'), { registry: options.registry, handlers: options.handlers });
}

function outcomeSpec(outcome: unknown, fallback: OutcomeKind): OutcomeSpec {
  const by = isObject(outcome) && typeof outcome.by === 'string' ? outcome.by : fallback;
  const spec: OutcomeSpec = by.startsWith('judge:') ? { by: 'judge', judge: by.slice('judge:'.length) } : { by: by as OutcomeKind };
  if (isObject(outcome) && typeof outcome.report_by === 'string') spec.reportBy = outcome.report_by;
  return spec;
}

function limitsSpec(limits: unknown): LimitsSpec {
  const spec: LimitsSpec = {};
  if (!isObject(limits)) return spec;
  if (typeof limits.max_rounds === 'number') spec.maxRounds = limits.max_rounds;
  if (typeof limits.max_messages === 'number') spec.maxMessages = limits.max_messages;
  if (typeof limits.timeout === 'string') spec.timeoutMs = parseDuration(limits.timeout);
  if (typeof limits.budget_usd === 'number') spec.budgetUsd = limits.budget_usd;
  return spec;
}

export function handlerSection(section: unknown, kind: 'hooks' | 'guards'): Record<string, HandlerEntry[]> {
  if (!isObject(section)) return {};
  const out: Record<string, HandlerEntry[]> = {};
  for (const [event, entries] of Object.entries(section)) {
    if (!Array.isArray(entries)) continue;
    out[event] = entries.filter(isObject).map((entry, i) => handlerEntry(entry, `/${kind}/${event}/${i}`));
  }
  return out;
}
