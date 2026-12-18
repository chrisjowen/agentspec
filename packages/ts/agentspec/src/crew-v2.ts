import type { ValidateFunction } from 'ajv/dist/2020.js';
import { loadPattern, type PatternInfo } from './crew.ts';
import { sortDiagnostics, type Diagnostic, type DiagnosticCode } from './diagnostics.ts';
import { handlerWithValidator } from './handlers.ts';
import { CREW_V2_EVENTS, CREW_V2_KEYS, crewV2ReferenceSites, handlerSites, isObject, pointer, pointerPath, suggest, type JsonObject } from './locations.ts';
import { resolvePinned } from './lock.ts';
import { parseReference, type Reference } from './reference.ts';
import { ResolveError } from './resolver.ts';
import { compileForeignSchema, schemaIssues, validateCrewV2Schema } from './schemas.ts';
import { checkDeclarations } from './declarations.ts';
import { findSecrets } from './secrets.ts';
import { INTERPOLATION, TEMPLATE_PATH as PATH } from './template.ts';
import { badEvalsPointers, besideDiagnostics } from './evals.ts';
import { checkLimitOverrides } from './limits.ts';
import { overrideDiagnostics } from './workspace.ts';
import type { ValidateOptions, ValidationResult } from './validate.ts';

/** Programs that interpret a string as code: a crew/v2 command never runs one, so no config holds a shell string. */
export const SHELLS = ['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'tcsh', 'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh'] as const;

/** Template roots every crew/v2 template may read, besides the workflow's own `as` bindings. */
export const TEMPLATE_ROOTS = ['input', 'params', 'trigger', 'key', 'instance', 'decision', 'gates', 'item', 'args'] as const;


const RESERVED_MEMBERS = ['coordinator', 'user'];
const STEP_KINDS = ['command', 'agent', 'template', 'workflow', 'gate'] as const;
type StepKind = (typeof STEP_KINDS)[number];

/** Validate a parsed crew/v2 document. */
export async function validateCrewV2(doc: unknown, options: ValidateOptions = {}): Promise<ValidationResult> {
  const diagnostics: Diagnostic[] = [];
  const add = (code: DiagnosticCode, ptr: string, message: string) => diagnostics.push({ code, pointer: ptr, message });
  const result = (pattern?: PatternInfo): ValidationResult => {
    const sorted = sortDiagnostics(diagnostics);
    const out: ValidationResult = { valid: sorted.length === 0, diagnostics: sorted, extensions: [], handlersChecked: options.handlers !== undefined };
    if (pattern) out.pattern = pattern;
    return out;
  };

  if (!isObject(doc)) {
    add('schema', '', 'a crew file must be a mapping');
    return result();
  }

  // References: syntax, kind, and file: containment.
  const badReferences = new Set<string>();
  const references: { pointer: string; ref: Reference }[] = [];
  for (const site of crewV2ReferenceSites(doc)) {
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
  if (!validateCrewV2Schema(doc)) {
    for (const issue of schemaIssues(validateCrewV2Schema.errors)) {
      if (badReferences.has(issue.pointer)) continue;
      if (issue.keyword === 'additionalProperties' && issue.pointer.lastIndexOf('/') === 0) continue;
      // oneOf/anyOf summaries repeat what the branch errors already said.
      if (issue.keyword === 'oneOf' || issue.keyword === 'anyOf') continue;
      add('schema', issue.pointer, issue.message);
    }
  }

  const members = isObject(doc.members) ? doc.members : {};
  const templates = isObject(doc.templates) ? doc.templates : {};
  const commands = isObject(doc.commands) ? doc.commands : {};
  const workflows = isObject(doc.workflows) ? doc.workflows : {};

  // Members and templates.
  for (const [section, entries] of [['members', members], ['templates', templates]] as const) {
    for (const [name, entry] of Object.entries(entries)) {
      if (RESERVED_MEMBERS.includes(name)) add('schema', pointer([section, name]), `"${name}" is reserved for the ${name} side of crew messages; name the ${section === 'members' ? 'member' : 'template'} something else`);
      if (!isObject(entry)) continue;
      if (section === 'members') {
        if ('agent' in entry && 'remote' in entry) add('schema', pointer([section, name]), 'set either agent or remote, not both');
        else if ('remote' in entry) {
          if ('params' in entry) add('member-override', pointer([section, name, 'params']), 'a remote member takes no params; its owner configures it');
          if (isObject(entry.overrides) && 'prompt_append' in entry.overrides) {
            add('member-override', pointer([section, name, 'overrides', 'prompt_append']), 'overrides never change a remote agent; only visibility applies to a remote member');
          }
          if (isObject(entry.overrides) && 'limits' in entry.overrides) {
            add('member-override', pointer([section, name, 'overrides', 'limits']), 'overrides never change a remote agent; only visibility applies to a remote member');
          }
          if ('commands' in entry) add('member-override', pointer([section, name, 'commands']), "a remote member's tools are its owner's; commands cannot be added to it");
        }
      }
      if (Array.isArray(entry.commands)) {
        entry.commands.forEach((command, i) => {
          if (typeof command === 'string' && !Object.hasOwn(commands, command)) {
            add('unknown-step', pointer([section, name, 'commands', i]), unknown('command', command, Object.keys(commands)));
          }
        });
      }
    }
  }
  for (const name of Object.keys(templates)) {
    if (Object.hasOwn(members, name)) add('duplicate-name', pointer(['templates', name]), `"${name}" is both a member and a template; give them different names`);
  }

  // Commands: a program, never a shell.
  for (const [name, command] of Object.entries(commands)) {
    if (!isObject(command) || typeof command.run !== 'string') continue;
    const program = command.run.split(/[\\/]/).pop() ?? command.run;
    if ((SHELLS as readonly string[]).includes(program.toLowerCase())) {
      add('shell-command', pointer(['commands', name, 'run']), `"${command.run}" is a shell; a command runs one program with its arguments, never a shell string`);
    }
  }

  // Pattern.
  let pattern: PatternInfo | undefined;
  let blockValidator: ValidateFunction | undefined;
  const patternRef = references.find((r) => r.pointer === '/pattern');
  if (patternRef) {
    const loaded = await loadPattern(patternRef.ref, options);
    if ('code' in loaded) add(loaded.code, '/pattern', loaded.message);
    else if ((CREW_V2_KEYS as readonly string[]).includes(loaded.info.block)) {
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
    if ((CREW_V2_KEYS as readonly string[]).includes(key) || owned.includes(key)) continue;
    const hint = suggest(key, [...CREW_V2_KEYS, ...owned]);
    add('unknown-key', pointer([key]), `unknown top-level key "${key}"${hint ? ` (did you mean "${hint}"?)` : "; only the crew's pattern can add a top-level key"}`);
  }

  // Step targets: command:<name>, agent:<member>, template:<name>, workflow:<name>, gate:<name>.
  const declared: Record<StepKind, string[]> = {
    command: Object.keys(commands),
    agent: Object.keys(members),
    template: Object.keys(templates),
    workflow: Object.keys(workflows),
    gate: [],
  };
  const checkTarget = (ptr: string, target: unknown, allowed: readonly StepKind[], gates: string[] = []) => {
    if (typeof target !== 'string') return;
    const colon = target.indexOf(':');
    const kind = target.slice(0, colon) as StepKind;
    const name = target.slice(colon + 1);
    if (!STEP_KINDS.includes(kind)) return; // the schema reports it
    if (!allowed.includes(kind)) {
      add('schema', ptr, `a ${kind}: step cannot be used here (allowed: ${allowed.map((k) => `${k}:`).join(', ')})`);
      return;
    }
    const names = kind === 'gate' ? gates : declared[kind];
    if (!names.includes(name)) add('unknown-step', ptr, unknown(kind === 'agent' ? 'member' : kind, name, names));
  };

  // The pattern's block: its schema, the members and the step targets it names.
  if (pattern && blockValidator) {
    const block = doc[pattern.block];
    if (block === undefined) {
      if (pattern.required) add('pattern-block', '', `${pattern.ref} needs a "${pattern.block}" block`);
    } else if (!blockValidator(block)) {
      for (const issue of schemaIssues(blockValidator.errors)) add('pattern-block', pointer([pattern.block]) + issue.pointer, `${issue.message} (schema from ${pattern.ref})`);
    }
    if (isObject(block)) {
      for (const field of pattern.memberFields) {
        const value = block[field];
        const names = [...Object.keys(members), ...Object.keys(templates)];
        const check = (ptr: string, v: unknown) => {
          if (typeof v === 'string' && !names.includes(v)) add('unknown-member', ptr, `member "${v}" is not a member of this crew${hintFor(v, names)}`);
        };
        if (Array.isArray(value)) value.forEach((v, i) => check(pointer([pattern!.block, field, i]), v));
        else check(pointer([pattern.block, field]), value);
      }
      for (const field of pattern.stepFields) {
        let value: unknown = block;
        for (const segment of pointerPath(field)) value = isObject(value) ? value[segment] : undefined;
        checkTarget(pointer([pattern.block]) + field, value, ['command', 'workflow', 'agent', 'template']);
      }
    }
  }

  // Template paths: every {{root...}} names something a template can read.
  const allBindings = new Set<string>();
  for (const workflow of Object.values(workflows)) for (const name of bindingNames(workflow)) allBindings.add(name);
  const checkTemplates = (value: unknown, path: (string | number)[], roots: ReadonlySet<string>) => {
    visitStrings(value, path, (text, at) => {
      for (const match of text.matchAll(INTERPOLATION)) {
        const expression = match[1] ?? '';
        if (!PATH.test(expression)) {
          add('interpolation', pointer(at), `"{{${expression}}}" is not a dotted path; templates only read values, as {{name.field}} (or {{name.field?}} when it may be missing)`);
          continue;
        }
        const root = expression.split('.')[0]!.replace(/\?$/, '');
        if (!roots.has(root)) add('unknown-binding', pointer(at), `"{{${expression}}}" reads "${root}", which nothing binds here${hintFor(root, roots)}`);
      }
      const open = text.split('{{').length - 1;
      const close = text.split('}}').length - 1;
      if (open !== close) add('interpolation', pointer(at), 'unbalanced {{ }} in a template');
    });
  };
  const checkCondition = (condition: unknown, path: (string | number)[], roots: ReadonlySet<string>) => {
    if (!isObject(condition)) return;
    for (const key of ['path', 'every', 'some'] as const) {
      const value = condition[key];
      if (typeof value !== 'string') continue;
      const root = value.split('.')[0]!;
      if (!roots.has(root)) add('unknown-binding', pointer([...path, key]), `"${value}" reads "${root}", which nothing binds here${hintFor(root, roots)}`);
    }
    for (const key of ['all', 'any'] as const) {
      const list = condition[key];
      if (Array.isArray(list)) list.forEach((c, i) => checkCondition(c, [...path, key, i], roots));
    }
    if (isObject(condition.not)) checkCondition(condition.not, [...path, 'not'], roots);
    // where: paths are relative to the list element, which may hold anything.
  };

  const crewRoots = new Set<string>([...TEMPLATE_ROOTS, ...allBindings]);
  for (const [name, command] of Object.entries(commands)) {
    if (!isObject(command)) continue;
    for (const field of ['args', 'cwd', 'env', 'idempotency'] as const) checkTemplates(command[field], ['commands', name, field], crewRoots);
    if (Array.isArray(command.args)) {
      command.args.forEach((arg, i) => {
        if (isObject(arg)) checkCondition(arg.when, ['commands', name, 'args', i, 'when'], crewRoots);
      });
    }
  }

  // Workflows.
  for (const [wfName, workflow] of Object.entries(workflows)) {
    if (!isObject(workflow)) continue;
    const base = ['workflows', wfName];
    const stages = Array.isArray(workflow.stages) ? workflow.stages.filter(isObject) : [];
    const gates = isObject(workflow.gates) ? workflow.gates : {};
    const gateNames = Object.keys(gates);
    const stageIds: string[] = [];
    const roots = new Set<string>([...TEMPLATE_ROOTS, ...bindingNames(workflow)]);
    const stepKinds: StepKind[] = ['command', 'agent', 'template', 'workflow', 'gate'];
    for (const name of bindingNames(workflow)) {
      if ((TEMPLATE_ROOTS as readonly string[]).includes(name)) add('duplicate-name', pointer(base), `workflow "${wfName}" binds "${name}" with as:, which would hide the template root of that name`);
    }

    (Array.isArray(workflow.stages) ? workflow.stages : []).forEach((stage, i) => {
      if (!isObject(stage) || typeof stage.id !== 'string') return;
      if (stageIds.includes(stage.id)) add('duplicate-name', pointer([...base, 'stages', i, 'id']), `stage "${stage.id}" is defined twice in workflow "${wfName}"`);
      stageIds.push(stage.id);
    });
    const checkRoute = (route: unknown, path: (string | number)[]) => {
      if (!isObject(route)) return;
      if (typeof route.goto === 'string' && !stageIds.includes(route.goto)) add('unknown-stage', pointer([...path, 'goto']), unknown('stage', route.goto, stageIds));
      if (typeof route.gate === 'string' && !gateNames.includes(route.gate)) add('unknown-gate', pointer([...path, 'gate']), unknown('gate', route.gate, gateNames));
      if ('max' in route && !('goto' in route)) add('schema', pointer([...path, 'max']), 'max bounds a goto route; it means nothing on this one');
      checkCondition(route.when, [...path, 'when'], roots);
    };
    const checkStep = (step: JsonObject, path: (string | number)[], allowed: readonly StepKind[]) => {
      checkTarget(pointer([...path, 'do']), step.do, allowed, gateNames);
      if (typeof step.do === 'string' && step.do === `workflow:${wfName}`) add('schema', pointer([...path, 'do']), `workflow "${wfName}" cannot run itself`);
      for (const field of ['with', 'prompt', 'cwd', 'key'] as const) checkTemplates(step[field], [...path, field], roots);
      if (typeof step.do === 'string' && 'prompt' in step && !/^(agent|template):/.test(step.do)) add('schema', pointer([...path, 'prompt']), 'prompt is for agent: and template: steps');
      if (typeof step.do === 'string' && 'key' in step && !step.do.startsWith('template:')) add('schema', pointer([...path, 'key']), 'key is for template: steps');
      if (typeof step.do === 'string' && /^(agent|template):/.test(step.do) && !('prompt' in step)) add('schema', pointer(path), `a ${step.do.split(':')[0]}: step needs a prompt`);
    };

    stages.forEach((stage) => {
      const i = (workflow.stages as unknown[]).indexOf(stage);
      const path = [...base, 'stages', i];
      checkStep(stage, path, stepKinds);
      checkCondition(stage.when, [...path, 'when'], roots);
      if (isObject(stage.until)) {
        checkTarget(pointer([...path, 'until', 'do']), stage.until.do, ['command', 'agent', 'template']);
        checkTemplates(stage.until.with, [...path, 'until', 'with'], roots);
        checkCondition(stage.until.when, [...path, 'until', 'when'], roots);
      }
      if (Array.isArray(stage.on)) stage.on.forEach((route, r) => checkRoute(route, [...path, 'on', r]));
    });

    for (const [gateName, gate] of Object.entries(gates)) {
      if (!isObject(gate)) continue;
      const path = [...base, 'gates', gateName];
      const by = Array.isArray(gate.by) ? gate.by : [];
      by.forEach((decider, d) => {
        if (typeof decider !== 'string') return;
        const ptr = pointer([...path, 'by', d]);
        if (decider === 'human') {
          if (d !== by.length - 1) add('gate-order', ptr, 'human decides every gate it is asked, so it must be the last decider');
        } else if (decider.startsWith('handler:')) {
          const handler = decider.slice('handler:'.length);
          const info = options.handlers && Object.hasOwn(options.handlers, handler) ? options.handlers[handler] : undefined;
          if (options.handlers && !info) add('unknown-handler', ptr, `unknown handler "${handler}"${hintFor(handler, Object.keys(options.handlers))}`);
          else if (info && !info.kinds?.includes('gate')) add('handler-kind', ptr, `"${handler}" is not registered as a gate handler (kinds: ${(info.kinds ?? ['hook', 'guard']).join(', ')})`);
        } else checkTarget(ptr, decider, ['agent', 'command']);
      });
      checkTemplates(gate.question, [...path, 'question'], roots);
      checkTemplates(gate.with, [...path, 'with'], roots);
      if (isObject(gate.then)) checkStep(gate.then, [...path, 'then'], ['command', 'agent', 'template', 'workflow']);
      if (isObject(gate.on)) for (const [verdict, route] of Object.entries(gate.on)) checkRoute(route, [...path, 'on', verdict]);
    }

    if (Array.isArray(workflow.finally)) {
      workflow.finally.forEach((step, f) => {
        if (!isObject(step)) return;
        checkStep(step, [...base, 'finally', f], ['command', 'agent', 'template', 'workflow']);
        checkCondition(step.when, [...base, 'finally', f, 'when'], roots);
      });
    }
    checkTemplates(workflow.key, [...base, 'key'], new Set(['input', 'params', 'trigger']));
    checkTemplates(workflow.output, [...base, 'output'], roots);
  }

  // Triggers.
  const triggerIds: string[] = [];
  (Array.isArray(doc.triggers) ? doc.triggers : []).forEach((trigger, t) => {
    if (!isObject(trigger)) return;
    if (typeof trigger.id === 'string') {
      if (triggerIds.includes(trigger.id)) add('duplicate-name', pointer(['triggers', t, 'id']), `trigger "${trigger.id}" is defined twice`);
      triggerIds.push(trigger.id);
    }
    checkTarget(pointer(['triggers', t, 'start']), trigger.start, ['workflow']);
    if ('input' in trigger && !('start' in trigger)) add('schema', pointer(['triggers', t, 'input']), 'input is for a trigger that starts a workflow');
    checkTemplates(trigger.input, ['triggers', t, 'input'], new Set(['trigger', 'params']));
  });

  // Events.
  const events = new Set<string>([...CREW_V2_EVENTS, ...(pattern?.events ?? [])]);
  for (const section of ['hooks', 'guards'] as const) {
    const byEvent = doc[section];
    if (!isObject(byEvent)) continue;
    for (const event of Object.keys(byEvent)) {
      if (!events.has(event)) add('unknown-event', pointer([section, event]), `unknown crew event "${event}"${hintFor(event, events)}`);
    }
  }

  // Handlers.
  if (options.handlers) {
    const catalog = options.handlers;
    for (const site of handlerSites(doc)) {
      const info = Object.hasOwn(catalog, site.handler) ? catalog[site.handler] : undefined;
      const kind = site.section === 'hooks' ? 'hook' : 'guard';
      if (!info) add('unknown-handler', `${site.pointer}/handler`, `unknown handler "${site.handler}"${hintFor(site.handler, Object.keys(catalog))}`);
      else if (info.kinds && !info.kinds.includes(kind)) add('handler-kind', `${site.pointer}/handler`, `"${site.handler}" is registered for ${info.kinds.join(' and ')}s only, not ${site.section}`);
      else {
        const validate = handlerWithValidator(info);
        if (validate && !validate(site.with ?? {})) {
          for (const issue of schemaIssues(validate.errors)) add('handler-with', `${site.pointer}/with${issue.pointer}`, `${issue.message} (schema from handler "${site.handler}")`);
        }
      }
    }
  }

  // Members' and templates' overrides.limits may only tighten their agents' limits.
  await checkLimitOverrides({ members, templates }, options, add);

  // Secrets, declared secrets and environment, and members' workspace overrides.
  for (const finding of findSecrets(doc)) add(finding.code, finding.pointer, finding.message);
  diagnostics.push(...(await besideDiagnostics(doc, options)));
  const checked = checkDeclarations(doc, options.handlers);
  for (const d of [...checked.diagnostics, ...overrideDiagnostics(doc)]) add(d.code, d.pointer, d.message);

  return { ...result(pattern), declarations: checked.declarations };
}

/** The names a workflow binds with `as`, in its stages, their `until`, its gates' `then` and its `finally` steps. */
function bindingNames(workflow: unknown): string[] {
  const names: string[] = [];
  if (!isObject(workflow)) return names;
  const take = (step: unknown) => {
    if (isObject(step) && typeof step.as === 'string') names.push(step.as);
  };
  for (const stage of Array.isArray(workflow.stages) ? workflow.stages : []) {
    take(stage);
    if (isObject(stage)) take(stage.until);
  }
  if (isObject(workflow.gates)) for (const gate of Object.values(workflow.gates)) if (isObject(gate)) take(gate.then);
  for (const step of Array.isArray(workflow.finally) ? workflow.finally : []) take(step);
  return names;
}

function unknown(what: string, name: string, names: Iterable<string>): string {
  return `${what} "${name}" is not declared in this crew${hintFor(name, names)}`;
}

function hintFor(name: string, names: Iterable<string>): string {
  const hint = suggest(name, names);
  return hint ? ` (did you mean "${hint}"?)` : '';
}

function visitStrings(value: unknown, path: (string | number)[], visit: (value: string, path: (string | number)[]) => void): void {
  if (typeof value === 'string') visit(value, path);
  else if (Array.isArray(value)) value.forEach((item, i) => visitStrings(item, [...path, i], visit));
  else if (isObject(value)) for (const [key, item] of Object.entries(value)) visitStrings(item, [...path, key], visit);
}
