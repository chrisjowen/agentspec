import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parse as parseYamlValue } from 'yaml';
import type { ValidateFunction } from 'ajv/dist/2020.js';
import { checkAgentTemplates, hasParamTemplate } from './agent-templates.ts';
import { contentFile } from './content.ts';
import { sortDiagnostics, type Diagnostic, type DiagnosticCode } from './diagnostics.ts';
import { handlerWithValidator, type HandlerCatalog } from './handlers.ts';
import {
  CORE_EVENTS,
  CORE_KEYS,
  handlerSites,
  isObject,
  pointer,
  referenceSites,
  suggest,
} from './locations.ts';
import { resolvePinned, type Lock } from './lock.ts';
import { parseReference, type Reference } from './reference.ts';
import { ResolveError, type RegistryResolver } from './resolver.ts';
import { compileForeignSchema, schemaIssues, validateAgentSchema, validateExtensionSchema } from './schemas.ts';
import { checkDeclarations, type Declarations } from './declarations.ts';
import { findSecrets } from './secrets.ts';
import { egressDiagnostics, workspaceDiagnostics } from './workspace.ts';
import { validateCrew, type PatternInfo } from './crew.ts';
import { validateCrewV2 } from './crew-v2.ts';
import { badEvalsPointers, besideDiagnostics, validateEvals } from './evals.ts';
import { parseYaml } from './yaml.ts';

export interface ValidateOptions {
  /** The config's directory. Needed to check `file:` references exist and stay inside it. */
  baseDir?: string | undefined;
  /** Resolves registry references; needed for any extension that is not a `file:` reference. */
  registry?: RegistryResolver | undefined;
  /** The handlers the runtime registers. Without it, handler names are not checked. */
  handlers?: HandlerCatalog | undefined;
  /** The lock file, when one exists: extensions resolve at their locked versions and `file:` parts must match their locked hashes. */
  lock?: Lock | undefined;
  /** The eval lock (`<base>.evals.lock`), when one exists: registry eval suites resolve at their locked versions. */
  evalsLock?: Lock | undefined;
  /** Leave the suites `evals` names unread, as a runtime does (EVALS_SPEC.md §1); the references are still checked for syntax. */
  ignoreEvals?: boolean | undefined;
}

/** A declared extension that resolved and loaded. */
export interface ExtensionInfo {
  ref: string;
  id: string;
  version: string;
  blocks: string[];
  events: string[];
}

export interface ValidationResult {
  valid: boolean;
  diagnostics: Diagnostic[];
  extensions: ExtensionInfo[];
  /** For a crew/v1 or crew/v2 document: the pattern, when it resolved and loaded. */
  pattern?: PatternInfo;
  /** For a crew/v1 document: the patterns nested in its pattern's block (composition), by reference as written. */
  nested?: Record<string, PatternInfo>;
  /** False when no handler catalogue was supplied, so handler names went unchecked. */
  handlersChecked: boolean;
  /** The secrets and environment values the file needs, declared or derived from its placeholders (§10.1). */
  declarations?: Declarations;
}

const coreKeys: ReadonlySet<string> = new Set(CORE_KEYS);
const EXTENSION_MANIFESTS = ['extension.yaml', 'extension.yml', 'extension.json'];

/** Validate a parsed agent/v1 document. */
export async function validateAgent(doc: unknown, options: ValidateOptions = {}): Promise<ValidationResult> {
  const diagnostics: Diagnostic[] = [];
  const add = (code: DiagnosticCode, ptr: string, message: string) => diagnostics.push({ code, pointer: ptr, message });
  const result = (extensions: ExtensionInfo[]): ValidationResult => {
    const sorted = sortDiagnostics(diagnostics);
    return { valid: sorted.length === 0, diagnostics: sorted, extensions, handlersChecked: options.handlers !== undefined };
  };

  if (!isObject(doc)) {
    add('schema', '', 'an agent file must be a mapping');
    return result([]);
  }

  // References: syntax, kind, and file: containment.
  const badReferences = new Set<string>();
  const references: { pointer: string; ref: Reference }[] = [];
  for (const site of referenceSites(doc)) {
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
      if (ref.scheme !== 'file' || ptr.startsWith('/extensions/')) continue;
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
  if (!validateAgentSchema(doc)) {
    for (const issue of schemaIssues(validateAgentSchema.errors)) {
      if (badReferences.has(issue.pointer)) continue;
      if (issue.schemaPath.startsWith('#/allOf/0/')) {
        add('prompt', '', 'set either prompt or prompt_ref, not both');
      } else if (issue.schemaPath.startsWith('#/allOf/1/')) {
        add('prompt', '', 'one of prompt or prompt_ref is required');
      } else if (issue.keyword === 'additionalProperties' && issue.pointer.lastIndexOf('/') === 0) {
        // Unknown top-level keys are reported below, once extensions are known.
      } else {
        add('schema', issue.pointer, issue.message);
      }
    }
  }

  // Agent tools: a sub-agent by ref or a remote agent, never both.
  if (isObject(doc.tools)) {
    for (const [name, tool] of Object.entries(doc.tools)) {
      if (isObject(tool) && tool.type === 'agent' && 'ref' in tool && 'remote' in tool) {
        add('schema', pointer(['tools', name]), 'set either ref or remote, not both');
      }
    }
  }

  // Extensions.
  const extensions: ExtensionInfo[] = [];
  const owners = new Map<string, string>();
  const blockValidators: { key: string; ext: string; validate: ValidateFunction }[] = [];
  const events = new Set<string>(CORE_EVENTS);
  const ids = new Map<string, string>();
  for (const { pointer: ptr, ref } of references) {
    if (!ptr.startsWith('/extensions/')) continue;
    const loaded = await loadExtension(ref, options);
    if ('code' in loaded) {
      add(loaded.code, ptr, loaded.message);
      continue;
    }
    const { manifest, info } = loaded;
    const other = ids.get(info.id);
    if (other !== undefined) {
      add('extension-conflict', ptr, `extension "${info.id}" is declared twice (${other} and ${ref.raw})`);
      continue;
    }
    ids.set(info.id, ref.raw);
    for (const [key, block] of Object.entries(manifest.blocks ?? {})) {
      const owner = owners.get(key);
      if (coreKeys.has(key)) {
        add('extension-conflict', ptr, `${ref.raw} claims "${key}", which is a core key`);
      } else if (owner !== undefined) {
        add('extension-conflict', ptr, `${ref.raw} and ${owner} both claim "${key}"`);
      } else {
        owners.set(key, ref.raw);
        try {
          blockValidators.push({ key, ext: ref.raw, validate: compileForeignSchema(block.schema) });
        } catch (error) {
          add('extension-invalid', ptr, `${ref.raw}: the schema for "${key}" does not compile: ${(error as Error).message}`);
        }
      }
    }
    for (const event of manifest.events ?? []) events.add(event.name);
    extensions.push(info);
  }

  // Unknown top-level keys.
  for (const key of Object.keys(doc)) {
    if (coreKeys.has(key) || owners.has(key)) continue;
    const hint = suggest(key, [...coreKeys, ...owners.keys()]);
    add(
      'unknown-key',
      pointer([key]),
      `unknown top-level key "${key}"${hint ? ` (did you mean "${hint}"?)` : '; only a declared extension can add top-level keys'}`,
    );
  }

  // Extension blocks.
  for (const { key, ext, validate } of blockValidators) {
    if (!Object.hasOwn(doc, key) || validate(doc[key])) continue;
    for (const issue of schemaIssues(validate.errors)) {
      add('extension-block', pointer([key]) + issue.pointer, `${issue.message} (schema from ${ext})`);
    }
  }

  // Events.
  for (const section of ['hooks', 'guards'] as const) {
    const byEvent = doc[section];
    if (!isObject(byEvent)) continue;
    for (const event of Object.keys(byEvent)) {
      if (events.has(event)) continue;
      const hint = suggest(event, events);
      add('unknown-event', pointer([section, event]), `unknown event "${event}"${hint ? ` (did you mean "${hint}"?)` : ''}`);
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
        // A `with:` that holds {{params...}} is checked once a session renders it.
        const validate = hasParamTemplate(site.with) ? undefined : handlerWithValidator(info);
        if (validate && !validate(site.with ?? {})) {
          for (const issue of schemaIssues(validate.errors)) {
            add('handler-with', `${site.pointer}/with${issue.pointer}`, `${issue.message} (schema from handler "${site.handler}")`);
          }
        }
      }
    }
  }

  // Templates and when: conditions.
  checkAgentTemplates(doc, add);

  // Secrets, declared secrets and environment, and the workspace.
  for (const finding of findSecrets(doc)) add(finding.code, finding.pointer, finding.message);
  const checked = checkDeclarations(doc, options.handlers);
  for (const d of [...checked.diagnostics, ...workspaceDiagnostics(doc.workspace, ['workspace']), ...egressDiagnostics(doc)]) add(d.code, d.pointer, d.message);

  diagnostics.push(...(await besideDiagnostics(doc, options)));
  return { ...result(extensions), declarations: checked.declarations };
}

interface ExtensionManifest {
  spec: 'extension/v1';
  id: string;
  version: string;
  blocks?: Record<string, { schema: unknown }>;
  events?: { name: string }[];
}

async function loadExtension(
  ref: Reference,
  options: ValidateOptions,
): Promise<{ manifest: ExtensionManifest; info: ExtensionInfo } | { code: DiagnosticCode; message: string }> {
  let resolved;
  try {
    resolved = await resolvePinned(ref, options, options.lock, { pinFiles: true });
  } catch (error) {
    if (!(error instanceof ResolveError)) throw error;
    const code: DiagnosticCode =
      error.code === 'file-escape' ? 'file-escape' : error.code === 'integrity-mismatch' ? 'integrity-mismatch' : 'extension-unresolved';
    return { code, message: error.message };
  }

  const file = EXTENSION_MANIFESTS.map((name) => contentFile(resolved.content, name)).find((data) => data !== undefined);
  if (!file) return { code: 'extension-invalid', message: `${ref.raw} has no ${EXTENSION_MANIFESTS.join(' or ')}` };
  let manifest: unknown;
  try {
    manifest = parseYamlValue(new TextDecoder().decode(file));
  } catch (error) {
    return { code: 'extension-invalid', message: `${ref.raw}: manifest is not valid YAML: ${(error as Error).message}` };
  }
  if (!validateExtensionSchema(manifest)) {
    const issues = schemaIssues(validateExtensionSchema.errors).map((i) => `${i.pointer || '/'} ${i.message}`);
    return { code: 'extension-invalid', message: `${ref.raw}: invalid extension manifest: ${issues.join('; ')}` };
  }
  const m = manifest as ExtensionManifest;
  if (ref.scheme === 'registry' && m.id !== ref.name) {
    return { code: 'extension-invalid', message: `${ref.raw} resolved to extension "${m.id}", not "${ref.name}"` };
  }
  if (resolved.version !== undefined && m.version !== resolved.version) {
    return { code: 'extension-invalid', message: `${ref.raw} resolved to version ${resolved.version} but its manifest says ${m.version}` };
  }
  return {
    manifest: m,
    info: {
      ref: ref.raw,
      id: m.id,
      version: m.version,
      blocks: Object.keys(m.blocks ?? {}),
      events: (m.events ?? []).map((e) => e.name),
    },
  };
}

/** Validate a parsed agent/v1, crew/v1, crew/v2 or evals/v1 document, by its `spec`. */
export async function validateDocument(doc: unknown, options: ValidateOptions = {}): Promise<ValidationResult> {
  if (isObject(doc) && doc.spec === 'evals/v1') return { ...validateEvals(doc, { handlers: options.handlers }), extensions: [], handlersChecked: options.handlers !== undefined };
  if (isObject(doc) && doc.spec === 'crew/v1') return validateCrew(doc, options);
  if (isObject(doc) && doc.spec === 'crew/v2') return validateCrewV2(doc, options);
  return validateAgent(doc, options);
}

/**
 * Validate an agent or crew file on disk (by its `spec`). `file:` references resolve from its
 * directory, and diagnostics carry source positions.
 */
export async function validateFile(path: string, options: Omit<ValidateOptions, 'baseDir'> = {}): Promise<ValidationResult> {
  const parsed = parseYaml(await readFile(path, 'utf8'));
  if (parsed.diagnostics.length > 0) {
    return { valid: false, diagnostics: parsed.diagnostics, extensions: [], handlersChecked: options.handlers !== undefined };
  }
  const result = await validateDocument(parsed.value, { ...options, baseDir: dirname(resolve(path)) });
  const diagnostics = sortDiagnostics(
    result.diagnostics.map((d) => {
      const pos = parsed.locate(d.pointer);
      return pos ? { ...d, line: pos.line, column: pos.column } : d;
    }),
  );
  return { ...result, diagnostics };
}
