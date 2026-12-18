import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { CREW_V2_EVENTS, limitCaps, parseLock, parseYaml, ResolveError, validateCrewV2, type Diagnostic, type Lock } from 'crewcompose';
import { handlerSection, loadMemberAgent, type LoadCrewOptions } from '../crew/load.ts';
import type { MemberSpec } from '../crew/types.ts';
import { AgentLoadError } from '../errors.ts';
import { lockPathFor, parseDuration, remoteSpec, workspaceSpec } from '../load.ts';
import { sessionPolicy } from '../load-sources.ts';
import type { JsonSchema } from '../types.ts';
import type { Condition } from './template.ts';
import type {
  ArgSpec,
  CommandSpec,
  GateSpec,
  ResolvedCrewV2,
  RetrySpec,
  RouteSpec,
  StageSpec,
  StepKind,
  StepSpec,
  TemplateSpec,
  TriggerSpec,
  Verdict,
  WorkflowSpec,
} from './types.ts';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/**
 * Load a crew/v2 file: validate it (schema, pattern, step targets, stages, gates, bindings,
 * commands, handlers, secrets), resolve its pattern and load every member and template agent,
 * all held to the crew's lock. Throws {@link AgentLoadError} with every problem when it cannot.
 */
export async function loadCrewV2(path: string, options: LoadCrewOptions = {}): Promise<ResolvedCrewV2> {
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
  if (!isObject(doc) || doc.spec !== 'crew/v2') throw new AgentLoadError(file, [{ code: 'schema', pointer: '/spec', message: 'not a crew/v2 file' }]);
  const baseDir = dirname(file);
  const validation = await validateCrewV2(doc, { baseDir, registry: options.registry, handlers: options.handlers, lock, ignoreEvals: true });
  if (!validation.valid || !validation.pattern) throw new AgentLoadError(file, locate(validation.diagnostics));
  const pattern = validation.pattern;

  const diagnostics: Diagnostic[] = [];
  const load = async (ref: string, pointer: string) => {
    try {
      return await loadMemberAgent(ref, baseDir, lock, options);
    } catch (error) {
      if (error instanceof AgentLoadError) diagnostics.push({ code: 'reference-unresolved', pointer, message: error.message });
      else if (error instanceof ResolveError) {
        diagnostics.push({ code: error.code === 'integrity-mismatch' ? 'integrity-mismatch' : 'reference-unresolved', pointer, message: error.message });
      } else throw error;
      return undefined;
    }
  };

  const members: MemberSpec[] = [];
  const memberCommands: Record<string, string[]> = {};
  for (const [name, entry] of Object.entries(isObject(doc.members) ? doc.members : {})) {
    if (!isObject(entry)) continue;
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
    memberCommands[name] = list(entry.commands).map(String);
    if (isObject(entry.remote)) {
      members.push({ ...base, kind: 'remote', description: str(entry.description) ?? name, remote: remoteSpec(entry.remote) });
      continue;
    }
    const ref = String(entry.agent);
    const agent = await load(ref, `/members/${name}/agent`);
    if (!agent) continue;
    members.push({ ...base, kind: 'local', ref, agent, params: isObject(entry.params) ? entry.params : {}, description: str(entry.description) ?? agent.description ?? name });
  }

  const templates: TemplateSpec[] = [];
  for (const [name, entry] of Object.entries(isObject(doc.templates) ? doc.templates : {})) {
    if (!isObject(entry)) continue;
    const ref = String(entry.agent);
    const agent = await load(ref, `/templates/${name}/agent`);
    if (!agent) continue;
    const overrides = isObject(entry.overrides) ? entry.overrides : {};
    const template: TemplateSpec = {
      name,
      ref,
      agent,
      description: str(entry.description) ?? agent.description ?? name,
      isolation: (str(entry.isolation) as TemplateSpec['isolation'] | undefined) ?? 'none',
      params: isObject(entry.params) ? entry.params : {},
      commands: list(entry.commands).map(String),
    };
    if (typeof entry.max === 'number') template.max = entry.max;
    if (typeof overrides.prompt_append === 'string') template.promptAppend = overrides.prompt_append;
    if (isObject(overrides.limits)) template.limits = Object.fromEntries(limitCaps(overrides.limits));
    if (isObject(overrides.workspace)) template.workspace = workspaceSpec(overrides.workspace);
    templates.push(template);
  }
  if (diagnostics.length > 0) throw new AgentLoadError(file, locate(diagnostics));

  const commands: Record<string, CommandSpec> = {};
  for (const [name, entry] of Object.entries(isObject(doc.commands) ? doc.commands : {})) {
    if (isObject(entry)) commands[name] = commandSpec(name, entry);
  }
  const workflows: Record<string, WorkflowSpec> = {};
  for (const [name, entry] of Object.entries(doc.workflows as Json)) {
    if (isObject(entry)) workflows[name] = workflowSpec(name, entry);
  }
  const limits = isObject(doc.limits) ? doc.limits : {};
  const crew: ResolvedCrewV2 = {
    path: file,
    name: String(doc.name),
    pattern,
    block: doc[pattern.block],
    params: (isObject(doc.params) ? doc.params : {}) as Record<string, JsonSchema>,
    members,
    memberCommands,
    templates,
    triggers: list(doc.triggers).filter(isObject).map(triggerSpec),
    commands,
    workflows,
    durable: isObject(doc.state) && doc.state.durable === true,
    ...(isObject(doc.session) ? { session: sessionPolicy(doc.session) } : {}),
    limits: {
      maxStageRuns: typeof limits.max_stage_runs === 'number' ? limits.max_stage_runs : 50,
      ...(typeof limits.max_in_flight === 'number' ? { maxInFlight: limits.max_in_flight } : {}),
      ...(typeof limits.timeout === 'string' ? { timeoutMs: parseDuration(limits.timeout) } : {}),
      ...(typeof limits.budget_usd === 'number' ? { budgetUsd: limits.budget_usd } : {}),
    },
    hooks: handlerSection(doc.hooks, 'hooks'),
    guards: handlerSection(doc.guards, 'guards'),
    events: [...CREW_V2_EVENTS, ...pattern.events],
    secretsDeclared: validation.declarations?.declared ?? false,
    secrets: validation.declarations?.secrets ?? {},
    environment: validation.declarations?.environment ?? {},
  };
  if (typeof doc.version === 'string') crew.version = doc.version;
  if (typeof doc.description === 'string') crew.description = doc.description;
  if (lock !== undefined) crew.lock = lock;
  return crew;
}

function retrySpec(value: unknown): RetrySpec | undefined {
  if (!isObject(value) || typeof value.max !== 'number') return undefined;
  return { max: value.max, everyMs: typeof value.every === 'string' ? parseDuration(value.every) : 0 };
}

function commandSpec(name: string, entry: Json): CommandSpec {
  const spec: CommandSpec = {
    name,
    run: String(entry.run),
    args: list(entry.args).map((arg): ArgSpec => (isObject(arg) ? { when: arg.when as Condition, args: list(arg.args).map(String) } : String(arg))),
    params: (isObject(entry.params) ? entry.params : {}) as Record<string, JsonSchema>,
    env: isObject(entry.env) ? Object.fromEntries(Object.entries(entry.env).map(([k, v]) => [k, String(v)])) : {},
    output: (str(entry.output) as CommandSpec['output'] | undefined) ?? 'text',
    okExit: Array.isArray(entry.ok_exit) ? entry.ok_exit.map(Number) : [0],
  };
  if (typeof entry.description === 'string') spec.description = entry.description;
  if (typeof entry.cwd === 'string') spec.cwd = entry.cwd;
  if (typeof entry.timeout === 'string') spec.timeoutMs = parseDuration(entry.timeout);
  const retry = retrySpec(entry.retry);
  if (retry) spec.retry = retry;
  if (typeof entry.idempotency === 'string') spec.idempotency = entry.idempotency;
  return spec;
}

/** Split `kind:target` (`template:worker`) into its parts. */
export function stepTarget(value: string): { kind: StepKind; target: string } {
  const colon = value.indexOf(':');
  return { kind: value.slice(0, colon) as StepKind, target: value.slice(colon + 1) };
}

function stepSpec(entry: Json): StepSpec {
  const step: StepSpec = stepTarget(String(entry.do));
  if (isObject(entry.with)) step.with = entry.with;
  for (const key of ['prompt', 'cwd', 'key', 'as'] as const) {
    const value = str(entry[key]);
    if (value !== undefined) step[key] = value;
  }
  if (isObject(entry.when)) step.when = entry.when;
  return step;
}

function routeSpec(entry: Json): RouteSpec {
  const route: RouteSpec = {};
  if (isObject(entry.when)) route.when = entry.when;
  if (typeof entry.goto === 'string') route.goto = entry.goto;
  if (typeof entry.gate === 'string') route.gate = entry.gate;
  if (typeof entry.fail === 'string') route.fail = entry.fail;
  if (entry.end === true) route.end = true;
  if (typeof entry.max === 'number') route.max = entry.max;
  return route;
}

function stageSpec(entry: Json): StageSpec {
  const stage: StageSpec = { ...stepSpec(entry), id: String(entry.id), on: list(entry.on).filter(isObject).map(routeSpec) };
  if (typeof entry.description === 'string') stage.description = entry.description;
  if (isObject(entry.until)) {
    const until = entry.until;
    stage.until = {
      step: stepSpec(until),
      when: until.when as Condition,
      everyMs: typeof until.every === 'string' ? parseDuration(until.every) : 30_000,
      ...(typeof until.timeout === 'string' ? { timeoutMs: parseDuration(until.timeout) } : {}),
    };
  }
  const retry = retrySpec(entry.retry);
  if (retry) stage.retry = retry;
  if (typeof entry.timeout === 'string') stage.timeoutMs = parseDuration(entry.timeout);
  return stage;
}

function workflowSpec(name: string, entry: Json): WorkflowSpec {
  const gates: Record<string, GateSpec> = {};
  for (const [gateName, gate] of Object.entries(isObject(entry.gates) ? entry.gates : {})) {
    if (!isObject(gate)) continue;
    const on: GateSpec['on'] = {};
    if (isObject(gate.on)) for (const [verdict, route] of Object.entries(gate.on)) if (isObject(route)) on[verdict as Verdict] = routeSpec(route);
    const spec: GateSpec = { name: gateName, by: list(gate.by).map(String), on };
    if (typeof gate.description === 'string') spec.description = gate.description;
    if (typeof gate.question === 'string') spec.question = gate.question;
    if (isObject(gate.with)) spec.with = gate.with;
    if (isObject(gate.then)) spec.then = stepSpec(gate.then);
    gates[gateName] = spec;
  }
  const workflow: WorkflowSpec = { name, stages: list(entry.stages).filter(isObject).map(stageSpec), gates, finally: list(entry.finally).filter(isObject).map(stepSpec) };
  if (typeof entry.description === 'string') workflow.description = entry.description;
  if (isObject(entry.input)) workflow.input = entry.input;
  if (typeof entry.key === 'string') workflow.key = entry.key;
  if (typeof entry.timeout === 'string') workflow.timeoutMs = parseDuration(entry.timeout);
  if ('output' in entry) workflow.output = entry.output;
  return workflow;
}

function triggerSpec(entry: Json): TriggerSpec {
  const trigger: TriggerSpec = { id: String(entry.id), on: entry.on as TriggerSpec['on'], immediately: entry.immediately !== false };
  if (typeof entry.description === 'string') trigger.description = entry.description;
  if (typeof entry.every === 'string') trigger.everyMs = parseDuration(entry.every);
  if (typeof entry.from === 'string') trigger.from = [entry.from];
  else if (Array.isArray(entry.from)) trigger.from = entry.from.map(String);
  if (typeof entry.start === 'string') trigger.start = stepTarget(entry.start).target;
  if (isObject(entry.input)) trigger.input = entry.input;
  return trigger;
}
