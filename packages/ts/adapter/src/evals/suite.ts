import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { evalsFieldDiagnostics, integrityOf, parseLock, parseYaml, validateDocument, type Diagnostic, type HandlerCatalog, type Lock, type RegistryResolver } from 'crewcompose';
import { localize } from '../a2a-card.ts';
import type { ScriptStep } from '../conformance/scripted.ts';
import type { LocalizedString } from '../types.ts';
import type { CaseLimits, EvalCase, EvalReport, Expectation, Fixtures } from './types.ts';

/** The subject or an eval document is invalid, or nothing can run: `crewcompose eval` exits 2. */
export class EvalInputError extends Error {
  readonly diagnostics: Diagnostic[];
  constructor(message: string, diagnostics: Diagnostic[] = []) {
    super(diagnostics.length > 0 ? `${message}\n${diagnostics.map((d) => `  ${d.line !== undefined ? `${d.line}:${d.column ?? 1} ` : ''}[${d.code}] ${d.pointer || '/'}: ${d.message}`).join('\n')}` : message);
    this.name = 'EvalInputError';
    this.diagnostics = diagnostics;
  }
}

export interface LoadPlanOptions {
  registry?: RegistryResolver | undefined;
  /** The host's handlers: the subject's and the judges' names are checked against them. */
  handlers?: HandlerCatalog | undefined;
}

/** A subject and its cases, ready to run. */
export interface EvalPlan {
  path: string;
  doc: Record<string, unknown>;
  subject: EvalReport['subject'];
  lock?: Lock;
  cases: EvalCase[];
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

function readLock(path: string): { lock: Lock; integrity: string } | undefined {
  if (!existsSync(path)) return undefined;
  const data = readFileSync(path);
  try {
    return { lock: parseLock(data.toString('utf8')), integrity: integrityOf({ type: 'file', data }) };
  } catch (error) {
    throw new EvalInputError(`${path}: ${(error as Error).message}`);
  }
}

/** Fixtures of a case over its suite's: doubles override by name, `human` and `secrets` whole. */
export function mergeFixtures(suite: Fixtures = {}, own: Fixtures = {}): Fixtures {
  const merged: Fixtures = {};
  for (const key of ['tools', 'members', 'commands'] as const) {
    if (suite[key] || own[key]) merged[key] = { ...suite[key], ...own[key] };
  }
  if (suite.mcp || own.mcp) {
    merged.mcp = { ...suite.mcp };
    for (const [server, tools] of Object.entries(own.mcp ?? {})) merged.mcp[server] = { ...merged.mcp[server], ...tools };
  }
  const human = own.human ?? suite.human;
  if (human) merged.human = human;
  const secrets = own.secrets ?? suite.secrets;
  if (secrets) merged.secrets = secrets;
  return merged;
}

/**
 * Load a subject (an agent/v1, crew/v1 or crew/v2 file) and every case of the eval suites its
 * `evals` names, validated (EVALS_SPEC.md §9) and with defaults applied.
 */
export async function loadEvalPlan(path: string, options: LoadPlanOptions = {}): Promise<EvalPlan> {
  const absolute = resolve(path);
  let text: Buffer;
  try {
    text = readFileSync(absolute);
  } catch (error) {
    throw new EvalInputError(`cannot read ${path}: ${(error as Error).message}`);
  }
  const parsed = parseYaml(text.toString('utf8'));
  if (parsed.diagnostics.length > 0) throw new EvalInputError(`${path} is not valid YAML`, parsed.diagnostics);
  const doc = parsed.value;
  if (!isObject(doc) || !['agent/v1', 'crew/v1', 'crew/v2'].includes(doc.spec as string)) {
    throw new EvalInputError(`${path} is not an agent/v1, crew/v1 or crew/v2 file`);
  }
  const baseDir = dirname(absolute);
  const stem = join(baseDir, basename(absolute, extname(absolute)));
  const lock = readLock(`${stem}.lock`);
  const evalsLock = readLock(`${stem}.evals.lock`)?.lock;
  const validation = await validateDocument(doc, { baseDir, registry: options.registry, handlers: options.handlers, lock: lock?.lock, evalsLock });
  if (!validation.valid) {
    throw new EvalInputError(`${path} is invalid`, validation.diagnostics.map((d) => ({ ...d, ...parsed.locate(d.pointer) })));
  }
  const { suites } = await evalsFieldDiagnostics(doc, { baseDir, registry: options.registry, handlers: options.handlers, evalsLock });
  if (suites.length === 0) throw new EvalInputError(`${path} names no eval suites (evals) that resolve`);

  const metadata = isObject(doc.metadata) ? doc.metadata : {};
  const starters = Array.isArray(metadata.starter_prompts) ? (metadata.starter_prompts as Json[]) : [];
  const defaultLocale = typeof metadata.default_locale === 'string' ? metadata.default_locale : 'en';
  const cases: EvalCase[] = [];
  for (const suite of suites) {
    const evals = suite.doc as Json;
    const defaults = isObject(evals.defaults) ? evals.defaults : {};
    for (const c of evals.cases as Json[]) {
      let input = c.input;
      let params = { ...(defaults.params as Json | undefined) };
      if (typeof c.starter === 'string') {
        const starter = starters.find((s) => s.id === c.starter)!;
        input = localize(starter.prompt as LocalizedString, defaultLocale, defaultLocale);
        params = { ...params, ...(starter.params as Json | undefined) };
      }
      const model = (c.model ?? defaults.model) as EvalCase['model'];
      const limits = (c.limits ?? defaults.limits) as CaseLimits | undefined;
      cases.push({
        suite: suite.ref,
        id: String(c.id),
        ...(typeof c.description === 'string' ? { description: c.description } : {}),
        input,
        ...(typeof c.workflow === 'string' ? { workflow: c.workflow } : {}),
        params: { ...params, ...(c.params as Json | undefined) },
        fixtures: mergeFixtures(evals.fixtures as Fixtures | undefined, c.fixtures as Fixtures | undefined),
        script: (c.script as ScriptStep[] | undefined) ?? [],
        repeat: Number(c.repeat ?? defaults.repeat ?? 1),
        passRate: Number(c.pass_rate ?? defaults.pass_rate ?? 1),
        ...(model ? { model } : {}),
        ...(limits ? { limits } : {}),
        expect: c.expect as Expectation[],
      });
    }
  }
  const subject: EvalReport['subject'] = {
    spec: doc.spec as EvalReport['subject']['spec'],
    name: String(doc.name),
    ...(typeof doc.version === 'string' ? { version: doc.version } : {}),
    path,
    integrity: integrityOf({ type: 'file', data: text }),
    ...(lock ? { lock: lock.integrity } : {}),
  };
  return { path: absolute, doc, subject, ...(lock ? { lock: lock.lock } : {}), cases };
}
