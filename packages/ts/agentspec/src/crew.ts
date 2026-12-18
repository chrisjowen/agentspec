import { parse as parseYamlValue } from 'yaml';
import type { ValidateFunction } from 'ajv/dist/2020.js';
import { contentFile } from './content.ts';
import { sortDiagnostics, type Diagnostic, type DiagnosticCode } from './diagnostics.ts';
import { handlerWithValidator } from './handlers.ts';
import { CREW_EVENTS, CREW_KEYS, crewReferenceSites, handlerSites, isObject, pointer, suggest, type ReferenceSite } from './locations.ts';
import { resolvePinned } from './lock.ts';
import { parseReference, type Reference } from './reference.ts';
import { ResolveError } from './resolver.ts';
import { compileForeignSchema, schemaIssues, validateCrewSchema, validatePatternSchema } from './schemas.ts';
import { nestedSite, nestedSpecs, pointerValues } from './nested.ts';
import { checkDeclarations } from './declarations.ts';
import { findSecrets } from './secrets.ts';
import { badEvalsPointers, besideDiagnostics } from './evals.ts';
import { checkLimitOverrides } from './limits.ts';
import { overrideDiagnostics } from './workspace.ts';
import type { ValidateOptions, ValidationResult } from './validate.ts';

/** The crew capabilities a pattern can require of its members. */
export const CREW_CAPABILITIES = ['native_subagents', 'parallel_sessions', 'structured_output', 'streaming', 'cost_reporting'] as const;
export type CrewCapability = (typeof CREW_CAPABILITIES)[number];

/** The kinds of `outcome.by`; `judge` stands for `judge:<member>`. */
export type OutcomeKind = 'lead' | 'answer' | 'vote' | 'last' | 'judge';

/** A crew's pattern that resolved and loaded: its pattern/v1 manifest, read. */
export interface PatternInfo {
  ref: string;
  id: string;
  version: string;
  description?: string;
  /** The top-level crew key the pattern owns. */
  block: string;
  required: boolean;
  /** Block fields (names, or JSON Pointers with `*`) whose values name members. */
  memberFields: string[];
  /** JSON Pointers (with `*`) into the block where a nested pattern may be written (composition). None when absent. */
  patternFields?: string[];
  requires: CrewCapability[];
  /** Supported `outcome.by` kinds; the first is the default. */
  outcomes: OutcomeKind[];
  events: string[];
  /** crew/v2: JSON Pointers into the block whose values are step targets. */
  stepFields: string[];
  /** JSON Schema of the block. */
  schema: unknown;
}

const crewKeys: ReadonlySet<string> = new Set(CREW_KEYS);
/** Message parties that are not members: the coordinator and the user. */
const RESERVED_MEMBERS = ['coordinator', 'user'];
const PATTERN_MANIFESTS = ['pattern.yaml', 'pattern.yml', 'pattern.json'];

interface PatternManifest {
  spec: 'pattern/v1';
  id: string;
  version: string;
  description?: string;
  block: string;
  required?: boolean;
  schema: unknown;
  member_fields?: string[];
  pattern_fields?: string[];
  step_fields?: string[];
  requires?: CrewCapability[];
  outcomes?: OutcomeKind[];
  events?: { name: string }[];
}

/** Validate a parsed crew/v1 document. */
export async function validateCrew(doc: unknown, options: ValidateOptions = {}): Promise<ValidationResult> {
  const diagnostics: Diagnostic[] = [];
  const add = (code: DiagnosticCode, ptr: string, message: string) => diagnostics.push({ code, pointer: ptr, message });
  const nested: Record<string, PatternInfo> = {};
  const result = (pattern?: PatternInfo): ValidationResult => {
    const sorted = sortDiagnostics(diagnostics);
    const out: ValidationResult = { valid: sorted.length === 0, diagnostics: sorted, extensions: [], handlersChecked: options.handlers !== undefined };
    if (pattern) out.pattern = pattern;
    if (Object.keys(nested).length > 0) out.nested = nested;
    return out;
  };

  if (!isObject(doc)) {
    add('schema', '', 'a crew file must be a mapping');
    return result();
  }

  // References: syntax, kind, and file: containment.
  const badReferences = new Set<string>();
  const references: { pointer: string; ref: Reference }[] = [];
  for (const site of crewReferenceSites(doc)) {
    if (typeof site.raw !== 'string') continue;
    const parsed = parseReference(site.raw, site.options);
    if (parsed.ok) references.push({ pointer: site.pointer, ref: parsed.ref });
    else {
      add(parsed.code, site.pointer, parsed.message);
      badReferences.add(site.pointer);
    }
  }
  for (const ptr of badEvalsPointers(doc)) badReferences.add(ptr);
  if (options.baseDir !== undefined) {
    for (const { pointer: ptr, ref } of references) {
      if (ref.scheme !== 'file' || ptr === '/pattern') continue;
      try {
        await resolvePinned(ref, { baseDir: options.baseDir }, options.lock, { pinFiles: true });
      } catch (error) {
        if (!(error instanceof ResolveError)) throw error;
        const code: DiagnosticCode =
          error.code === 'file-escape' ? 'file-escape' : error.code === 'integrity-mismatch' ? 'integrity-mismatch' : 'file-not-found';
        add(code, ptr, error.message);
      }
    }
  }

  // Core schema.
  if (!validateCrewSchema(doc)) {
    for (const issue of schemaIssues(validateCrewSchema.errors)) {
      if (badReferences.has(issue.pointer)) continue;
      // Unknown top-level keys are reported below, once the pattern's block is known.
      if (issue.keyword === 'additionalProperties' && issue.pointer.lastIndexOf('/') === 0) continue;
      add('schema', issue.pointer, issue.message);
    }
  }

  // Members: a local agent file or a remote agent, never both; remote agents are not changed.
  const members = isObject(doc.members) ? Object.keys(doc.members) : [];
  if (isObject(doc.members)) {
    for (const [name, member] of Object.entries(doc.members)) {
      if (RESERVED_MEMBERS.includes(name)) add('schema', pointer(['members', name]), `"${name}" is reserved for the ${name} side of crew messages; name the member something else`);
      if (!isObject(member)) continue;
      if ('agent' in member && 'remote' in member) add('schema', pointer(['members', name]), 'set either agent or remote, not both');
      else if ('remote' in member) {
        if ('params' in member) add('member-override', pointer(['members', name, 'params']), 'a remote member takes no params; its owner configures it');
        if (isObject(member.overrides) && 'prompt_append' in member.overrides) {
          add('member-override', pointer(['members', name, 'overrides', 'prompt_append']), "overrides never change a remote agent; only visibility applies to a remote member");
        }
        if (isObject(member.overrides) && 'limits' in member.overrides) {
          add('member-override', pointer(['members', name, 'overrides', 'limits']), "overrides never change a remote agent; only visibility applies to a remote member");
        }
      }
    }
  }

  // Pattern.
  let pattern: PatternInfo | undefined;
  let blockValidator: ValidateFunction | undefined;
  const patternRef = references.find((r) => r.pointer === '/pattern');
  if (patternRef) {
    const loaded = await loadPattern(patternRef.ref, options);
    if ('code' in loaded) add(loaded.code, '/pattern', loaded.message);
    else if (crewKeys.has(loaded.info.block)) {
      add('pattern-invalid', '/pattern', `${patternRef.ref.raw} claims "${loaded.info.block}", which is a core crew key`);
    } else {
      try {
        blockValidator = compileForeignSchema(loaded.info.schema);
        pattern = loaded.info;
      } catch (error) {
        add('pattern-invalid', '/pattern', `${patternRef.ref.raw}: the schema for "${loaded.info.block}" does not compile: ${(error as Error).message}`);
      }
    }
  }

  // Unknown top-level keys.
  const owned = pattern ? [pattern.block] : [];
  for (const key of Object.keys(doc)) {
    if (crewKeys.has(key) || owned.includes(key)) continue;
    const hint = suggest(key, [...crewKeys, ...owned]);
    add(
      'unknown-key',
      pointer([key]),
      `unknown top-level key "${key}"${hint ? ` (did you mean "${hint}"?)` : "; only the crew's pattern can add a top-level key"}`,
    );
  }

  // The pattern's block and the members it names.
  const checkMember = (ptr: string, name: unknown, what: string) => {
    if (typeof name !== 'string' || members.includes(name)) return;
    const hint = suggest(name, members);
    add('unknown-member', ptr, `${what} "${name}" is not a member of this crew${hint ? ` (did you mean "${hint}"?)` : ''}`);
  };
  const checkBlock = async (info: PatternInfo, validate: ValidateFunction, block: unknown, at: string): Promise<void> => {
    if (block === undefined) {
      if (info.required) add('pattern-block', at.slice(0, at.lastIndexOf('/')), `${info.ref} needs a "${info.block}" block`);
      return;
    }
    if (!validate(block)) {
      for (const issue of schemaIssues(validate.errors)) add('pattern-block', at + issue.pointer, `${issue.message} (schema from ${info.ref})`);
    }
    for (const field of info.memberFields) {
      for (const found of pointerValues(block, field.startsWith('/') ? field : `/${field}`)) {
        if (typeof found.value === 'string') checkMember(at + found.pointer, found.value, 'member');
        else if (Array.isArray(found.value)) found.value.forEach((v, i) => checkMember(`${at}${found.pointer}/${i}`, v, 'member'));
      }
    }
    for (const inner of nestedSpecs(info, block, at)) await checkNested(inner.spec, inner.pointer);
  };
  // A nested pattern (composition): its reference, its keys, then its block like the crew's own.
  const checkNested = async (spec: Record<string, unknown>, at: string): Promise<void> => {
    const parsed = parseReference(typeof spec.pattern === 'string' ? spec.pattern : '', { kind: 'pattern', allowBare: true });
    if (!parsed.ok) return void add(parsed.code, `${at}/pattern`, parsed.message);
    const loaded = await loadPattern(parsed.ref, options);
    if ('code' in loaded) return void add(loaded.code, `${at}/pattern`, loaded.message);
    let validate: ValidateFunction;
    try {
      validate = compileForeignSchema(loaded.info.schema);
    } catch (error) {
      return void add('pattern-invalid', `${at}/pattern`, `${parsed.ref.raw}: the schema for "${loaded.info.block}" does not compile: ${(error as Error).message}`);
    }
    nested[parsed.ref.raw] = loaded.info;
    for (const key of Object.keys(spec)) {
      if (key !== 'pattern' && key !== loaded.info.block) add('unknown-key', `${at}${pointer([key])}`, `unknown key "${key}" in a nested ${parsed.ref.raw}: it takes pattern and ${loaded.info.block}`);
    }
    await checkBlock(loaded.info, validate, spec[loaded.info.block], `${at}${pointer([loaded.info.block])}`);
  };
  if (pattern && blockValidator) await checkBlock(pattern, blockValidator, doc[pattern.block], pointer([pattern.block]));

  // Outcome.
  if (isObject(doc.outcome)) {
    const by = doc.outcome.by;
    if (typeof by === 'string' && /^(lead|answer|vote|last|judge:.+)$/.test(by)) {
      const kind = (by.startsWith('judge:') ? 'judge' : by) as OutcomeKind;
      if (kind === 'judge') checkMember('/outcome/by', by.slice('judge:'.length), 'judge');
      if (pattern && !pattern.outcomes.includes(kind)) {
        add('pattern-block', '/outcome/by', `${pattern.ref} does not support outcome.by ${kind} (it supports ${pattern.outcomes.join(', ')})`);
      }
    }
    checkMember('/outcome/report_by', doc.outcome.report_by, 'report_by');
  }

  // Events.
  const events = new Set<string>([...CREW_EVENTS, ...(pattern?.events ?? []), ...Object.values(nested).flatMap((n) => n.events)]);
  for (const section of ['hooks', 'guards'] as const) {
    const byEvent = doc[section];
    if (!isObject(byEvent)) continue;
    for (const event of Object.keys(byEvent)) {
      if (events.has(event)) continue;
      const hint = suggest(event, events);
      add('unknown-event', pointer([section, event]), `unknown crew event "${event}"${hint ? ` (did you mean "${hint}"?)` : ''}`);
    }
  }

  // Handlers.
  if (options.handlers) {
    const catalog = options.handlers;
    for (const site of handlerSites(doc)) {
      const info = Object.hasOwn(catalog, site.handler) ? catalog[site.handler] : undefined;
      const kind = site.section === 'hooks' ? 'hook' : 'guard';
      if (!info) {
        const hint = suggest(site.handler, Object.keys(catalog));
        add('unknown-handler', `${site.pointer}/handler`, `unknown handler "${site.handler}"${hint ? ` (did you mean "${hint}"?)` : ''}`);
      } else if (info.kinds && !info.kinds.includes(kind)) {
        add('handler-kind', `${site.pointer}/handler`, `"${site.handler}" is registered for ${info.kinds.join(' and ')}s only, not ${site.section}`);
      } else {
        const validate = handlerWithValidator(info);
        if (validate && !validate(site.with ?? {})) {
          for (const issue of schemaIssues(validate.errors)) {
            add('handler-with', `${site.pointer}/with${issue.pointer}`, `${issue.message} (schema from handler "${site.handler}")`);
          }
        }
      }
    }
  }

  // A member's overrides.limits may only tighten its agent's limits.
  await checkLimitOverrides({ members: doc.members }, options, add);

  // Secrets, declared secrets and environment, and members' workspace overrides.
  for (const finding of findSecrets(doc)) add(finding.code, finding.pointer, finding.message);
  diagnostics.push(...(await besideDiagnostics(doc, options)));
  const checked = checkDeclarations(doc, options.handlers);
  for (const d of [...checked.diagnostics, ...overrideDiagnostics(doc)]) add(d.code, d.pointer, d.message);

  return { ...result(pattern), declarations: checked.declarations };
}

/** Resolve a pattern reference and read its pattern/v1 manifest. */
export async function loadPattern(ref: Reference, options: ValidateOptions): Promise<{ info: PatternInfo } | { code: DiagnosticCode; message: string }> {
  let resolved;
  try {
    resolved = await resolvePinned(ref, options, options.lock, { pinFiles: true });
  } catch (error) {
    if (!(error instanceof ResolveError)) throw error;
    const code: DiagnosticCode =
      error.code === 'file-escape' ? 'file-escape' : error.code === 'integrity-mismatch' ? 'integrity-mismatch' : 'pattern-unresolved';
    return { code, message: error.message };
  }

  const file = PATTERN_MANIFESTS.map((name) => contentFile(resolved.content, name)).find((data) => data !== undefined);
  if (!file) return { code: 'pattern-invalid', message: `${ref.raw} has no ${PATTERN_MANIFESTS.join(' or ')}` };
  let manifest: unknown;
  try {
    manifest = parseYamlValue(new TextDecoder().decode(file));
  } catch (error) {
    return { code: 'pattern-invalid', message: `${ref.raw}: manifest is not valid YAML: ${(error as Error).message}` };
  }
  if (!validatePatternSchema(manifest)) {
    const issues = schemaIssues(validatePatternSchema.errors).map((i) => `${i.pointer || '/'} ${i.message}`);
    return { code: 'pattern-invalid', message: `${ref.raw}: invalid pattern manifest: ${issues.join('; ')}` };
  }
  const m = manifest as PatternManifest;
  if (ref.scheme === 'registry' && m.id !== ref.name) {
    return { code: 'pattern-invalid', message: `${ref.raw} resolved to pattern "${m.id}", not "${ref.name}"` };
  }
  if (resolved.version !== undefined && m.version !== resolved.version) {
    return { code: 'pattern-invalid', message: `${ref.raw} resolved to version ${resolved.version} but its manifest says ${m.version}` };
  }
  const info: PatternInfo = {
    ref: ref.raw,
    id: m.id,
    version: m.version,
    block: m.block,
    required: m.required ?? false,
    memberFields: m.member_fields ?? [],
    patternFields: m.pattern_fields ?? [],
    requires: m.requires ?? [],
    outcomes: m.outcomes ?? ['lead', 'answer', 'vote', 'last', 'judge'],
    events: (m.events ?? []).map((e) => e.name),
    stepFields: m.step_fields ?? [],
    schema: m.schema,
  };
  if (m.description !== undefined) info.description = m.description;
  return { info };
}

/**
 * The reference sites of the patterns nested in a crew/v1 document's pattern block, found by
 * resolving each pattern's manifest (its `pattern_fields`). Patterns that do not resolve are skipped.
 */
export async function nestedPatternSites(doc: unknown, options: ValidateOptions): Promise<ReferenceSite[]> {
  const sites: ReferenceSite[] = [];
  const walk = async (raw: unknown, container: Record<string, unknown>, at: string): Promise<void> => {
    const parsed = parseReference(typeof raw === 'string' ? raw : '', { kind: 'pattern', allowBare: true });
    if (!parsed.ok) return;
    const loaded = await loadPattern(parsed.ref, options);
    if ('code' in loaded) return;
    for (const inner of nestedSpecs(loaded.info, container[loaded.info.block], `${at}${pointer([loaded.info.block])}`)) {
      sites.push(nestedSite(inner));
      await walk(inner.spec.pattern, inner.spec, inner.pointer);
    }
  };
  if (isObject(doc) && doc.spec === 'crew/v1') await walk(doc.pattern, doc, '');
  return sites;
}
