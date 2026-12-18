import { sortDiagnostics, type Diagnostic, type DiagnosticCode } from './diagnostics.ts';
import { contentFile } from './content.ts';
import { handlerWithValidator, type HandlerCatalog } from './handlers.ts';
import { evalsSites, isObject, pointer, suggest, type JsonObject } from './locations.ts';
import { resolvePinned, type Lock } from './lock.ts';
import { parseReference } from './reference.ts';
import { ResolveError, type RegistryResolver } from './resolver.ts';
import { compileForeignSchema, schemaIssues, validateEvalsSchema } from './schemas.ts';
import { metadataDiagnostics } from './metadata.ts';
import { findSecrets } from './secrets.ts';
import { parseYaml } from './yaml.ts';

export interface EvalsOptions {
  /** The handlers the runtime registers: judge handlers are checked against it. */
  handlers?: HandlerCatalog | undefined;
  /** The agent or crew document the suite tests: starters, doubles, params and workflows are checked against it. */
  subject?: unknown;
}

/** Expectation forms only a crew can satisfy. */
const CREW_ONLY = ['outcome', 'votes', 'message_denied', 'stages', 'bindings'];
/** Expectation forms only crew/v2 can satisfy. */
const CREW_V2_ONLY = ['stages', 'bindings'];

/** Every expectation in a list, nested ones (`not`, `all`, `any`) included, with its pointer. */
function* expectations(list: unknown, at: string): Generator<{ pointer: string; kind: string; value: unknown }> {
  if (!Array.isArray(list)) return;
  for (const [i, entry] of list.entries()) yield* expectation(entry, `${at}/${i}`);
}

function* expectation(entry: unknown, ptr: string): Generator<{ pointer: string; kind: string; value: unknown }> {
  if (!isObject(entry)) return;
  const [kind] = Object.keys(entry);
  if (kind === undefined) return;
  yield { pointer: ptr, kind, value: entry[kind] };
  if (kind === 'not') yield* expectation(entry.not, `${ptr}/not`);
  if (kind === 'all' || kind === 'any') yield* expectations(entry[kind], `${ptr}/${kind}`);
}

/** The names a subject's tools, MCP servers, members, commands, workflows and params go by. */
function subjectNames(subject: JsonObject) {
  const keys = (value: unknown) => (isObject(value) ? Object.keys(value) : []);
  const tools = isObject(subject.tools) ? Object.entries(subject.tools) : [];
  return {
    spec: subject.spec,
    // Tool sets and sub-agents add tools whose names only resolving them reveals: then any tool name may be doubled.
    tools: tools.some(([, t]) => isObject(t) && ('use' in t || 'ref' in t)) ? undefined : tools.map(([name]) => name),
    mcp: keys(subject.mcp),
    members: keys(subject.members),
    commands: keys(subject.commands),
    workflows: keys(subject.workflows),
    params: isObject(subject.params) ? subject.params : {},
    starters: new Set(
      isObject(subject.metadata) && Array.isArray(subject.metadata.starter_prompts)
        ? subject.metadata.starter_prompts.flatMap((s) => (isObject(s) && typeof s.id === 'string' ? [s.id] : []))
        : [],
    ),
  };
}

/** Validate an evals/v1 document (EVALS_SPEC.md §9). */
export function validateEvals(doc: unknown, options: EvalsOptions = {}): { valid: boolean; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const add = (code: DiagnosticCode, ptr: string, message: string) => diagnostics.push({ code, pointer: ptr, message });
  const done = () => {
    const sorted = sortDiagnostics(diagnostics);
    return { valid: sorted.length === 0, diagnostics: sorted };
  };
  if (!validateEvalsSchema(doc)) {
    for (const issue of schemaIssues(validateEvalsSchema.errors)) {
      if (issue.keyword === 'oneOf' || issue.keyword === 'anyOf' || issue.keyword === 'not') continue;
      add('schema', issue.pointer, issue.message);
    }
    if (diagnostics.length === 0) add('schema', '', 'is not a valid evals/v1 document');
    return done();
  }
  const evals = doc as JsonObject;
  const cases = evals.cases as JsonObject[];
  const subject = isObject(options.subject) ? subjectNames(options.subject) : undefined;

  const ids = new Set<string>();
  cases.forEach((c, i) => {
    const at = pointer(['cases', i]);
    if (ids.has(c.id as string)) add('schema', `${at}/id`, `case id "${String(c.id)}" is used twice`);
    ids.add(c.id as string);
    for (const e of expectations(c.expect, `${at}/expect`)) {
      if (e.kind === 'judge' && options.handlers && isObject(e.value)) checkJudge(e.value, `${e.pointer}/judge`, options.handlers, add);
      if (subject && subject.spec === 'agent/v1' && CREW_ONLY.includes(e.kind)) add('schema', e.pointer, `"${e.kind}" needs a crew; this suite tests an agent`);
      if (subject && subject.spec === 'crew/v1' && CREW_V2_ONLY.includes(e.kind)) add('schema', e.pointer, `"${e.kind}" needs a crew/v2 workflow`);
    }
    if (!subject) return;
    if (typeof c.starter === 'string' && !subject.starters.has(c.starter)) {
      add('schema', `${at}/starter`, `no starter prompt has id "${c.starter}" in the subject's metadata`);
    }
    if (typeof c.workflow === 'string' && !subject.workflows.includes(c.workflow)) add('schema', `${at}/workflow`, `the subject has no workflow "${c.workflow}"`);
    if (subject.spec === 'crew/v2' && c.workflow === undefined && subject.workflows.length > 1) add('schema', at, 'the crew has several workflows; name one with workflow');
    checkFixtures(c.fixtures, `${at}/fixtures`, subject, add);
    checkParams(c.params, `${at}/params`, subject.params, add);
  });
  if (subject) {
    checkFixtures(evals.fixtures, '/fixtures', subject, add);
    checkParams(isObject(evals.defaults) ? evals.defaults.params : undefined, '/defaults/params', subject.params, add);
  }
  for (const finding of findSecrets(doc)) add(finding.code, finding.pointer, finding.message);
  return done();
}

function checkJudge(judge: JsonObject, at: string, catalog: HandlerCatalog, add: (code: DiagnosticCode, ptr: string, message: string) => void): void {
  const name = String(judge.handler);
  const info = Object.hasOwn(catalog, name) ? catalog[name] : undefined;
  if (!info) {
    const hint = suggest(name, Object.keys(catalog));
    add('unknown-handler', `${at}/handler`, `unknown judge handler "${name}"${hint ? ` (did you mean "${hint}"?)` : ''}`);
  } else if (!(info.kinds ?? ['hook', 'guard']).includes('judge')) {
    add('handler-kind', `${at}/handler`, `"${name}" is not registered as a judge`);
  } else {
    const validate = handlerWithValidator(info);
    if (validate && !validate(judge.with ?? {})) {
      for (const issue of schemaIssues(validate.errors)) add('handler-with', `${at}/with${issue.pointer}`, `${issue.message} (schema from judge "${name}")`);
    }
  }
}

function checkFixtures(fixtures: unknown, at: string, subject: ReturnType<typeof subjectNames>, add: (code: DiagnosticCode, ptr: string, message: string) => void): void {
  if (!isObject(fixtures)) return;
  const check = (section: string, names: string[] | undefined, what: string) => {
    const doubles = fixtures[section];
    if (!isObject(doubles) || names === undefined) return;
    for (const name of Object.keys(doubles)) {
      if (!names.includes(name)) add('schema', `${at}/${section}${pointer([name])}`, `the subject has no ${what} "${name}"`);
    }
  };
  check('tools', subject.spec === 'agent/v1' ? subject.tools : undefined, 'tool');
  check('mcp', subject.spec === 'agent/v1' ? subject.mcp : undefined, 'MCP server');
  check('members', subject.spec === 'agent/v1' ? [] : subject.members, 'member');
  check('commands', subject.spec === 'crew/v2' ? subject.commands : [], 'command');
}

function checkParams(params: unknown, at: string, schemas: JsonObject, add: (code: DiagnosticCode, ptr: string, message: string) => void): void {
  if (!isObject(params)) return;
  for (const [name, value] of Object.entries(params)) {
    if (!Object.hasOwn(schemas, name)) {
      add('schema', `${at}${pointer([name])}`, `the subject has no param "${name}"`);
      continue;
    }
    let validate;
    try {
      validate = compileForeignSchema(schemas[name]);
    } catch {
      continue;
    }
    if (!validate(value)) for (const issue of schemaIssues(validate.errors)) add('schema', `${at}${pointer([name])}${issue.pointer}`, `param "${name}" ${issue.message}`);
  }
}

export interface EvalsFieldOptions {
  baseDir?: string | undefined;
  registry?: RegistryResolver | undefined;
  handlers?: HandlerCatalog | undefined;
  /** The eval lock (`<base>.evals.lock`), when one exists. */
  evalsLock?: Lock | undefined;
}

/** An eval suite a file names, resolved and parsed. */
export interface LoadedSuite {
  ref: string;
  pointer: string;
  doc: unknown;
}

/** The documents a directory eval part may hold, in order of preference. */
const SUITE_FILES = ['evals.yaml', 'evals.yml', 'evals.json'];

/**
 * Check a file's `evals` field (EVALS_SPEC.md §1): reference syntax and kind, and each suite
 * that resolves (a `file:` one with a base directory, a registry one with a registry) against
 * evals/v1 with the file as its subject. Problems inside a suite are `evals-invalid`.
 */
export async function evalsFieldDiagnostics(doc: JsonObject, options: EvalsFieldOptions = {}): Promise<{ diagnostics: Diagnostic[]; suites: LoadedSuite[] }> {
  const diagnostics: Diagnostic[] = [];
  const suites: LoadedSuite[] = [];
  const add = (code: DiagnosticCode, ptr: string, message: string) => diagnostics.push({ code, pointer: ptr, message });
  for (const site of evalsSites(doc)) {
    if (typeof site.raw !== 'string') continue;
    const parsed = parseReference(site.raw, site.options);
    if (!parsed.ok) {
      add(parsed.code, site.pointer, parsed.message);
      continue;
    }
    const ref = parsed.ref;
    if (ref.scheme === 'file' ? options.baseDir === undefined : options.registry === undefined) continue;
    let resolved;
    try {
      resolved = await resolvePinned(ref, { baseDir: options.baseDir, registry: options.registry }, options.evalsLock, { pinFiles: true });
    } catch (error) {
      if (!(error instanceof ResolveError)) throw error;
      const code: DiagnosticCode =
        error.code === 'file-escape' || error.code === 'integrity-mismatch' ? error.code : ref.scheme === 'file' ? 'file-not-found' : 'reference-unresolved';
      add(code, site.pointer, error.message);
      continue;
    }
    const file = SUITE_FILES.map((name) => contentFile(resolved.content, name)).find((data) => data !== undefined);
    if (!file) {
      add('evals-invalid', site.pointer, `${ref.raw} has no ${SUITE_FILES.join(' or ')}`);
      continue;
    }
    const text = parseYaml(new TextDecoder().decode(file));
    if (text.diagnostics.length > 0) {
      add('evals-invalid', site.pointer, `${ref.raw}: ${text.diagnostics[0]!.message}`);
      continue;
    }
    const result = validateEvals(text.value, { handlers: options.handlers, subject: doc });
    for (const d of result.diagnostics) {
      const pos = text.locate(d.pointer);
      add('evals-invalid', site.pointer, `${ref.raw}${pos ? `:${pos.line}:${pos.column}` : ''} [${d.code}] ${d.pointer || '/'}: ${d.message}`);
    }
    suites.push({ ref: ref.raw, pointer: site.pointer, doc: text.value });
  }
  return { diagnostics, suites };
}

/** The `evals` entries that are not well-formed references: their schema errors only repeat the reference diagnostic. */
export function badEvalsPointers(doc: JsonObject): string[] {
  return evalsSites(doc).flatMap((site) => (typeof site.raw === 'string' && !parseReference(site.raw, site.options).ok ? [site.pointer] : []));
}

/** What validating any agent or crew file adds for catalogue metadata (agent/v1 §3.1) and its eval suites (§3.2). */
export async function besideDiagnostics(doc: JsonObject, options: EvalsFieldOptions & { lock?: Lock | undefined; ignoreEvals?: boolean | undefined }): Promise<Diagnostic[]> {
  const evals = options.ignoreEvals ? [] : (await evalsFieldDiagnostics(doc, options)).diagnostics;
  return [...(await metadataDiagnostics(doc, options)), ...evals];
}
