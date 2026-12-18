import type { ValidateFunction } from 'ajv/dist/2020.js';
import { contentFile, type Content } from './content.ts';
import type { DiagnosticCode } from './diagnostics.ts';
import type { ExtensionInfo } from './extension-manifest.ts';
import { isObject } from './locations.ts';
import { resolvePinned, type Lock } from './lock.ts';
import { parseReference, type Reference } from './reference.ts';
import { ResolveError, type ResolveContext } from './resolver.ts';
import { compileForeignSchema, schemaIssues, validateUiLibrarySchema } from './schemas.ts';
import { parseYaml } from './yaml.ts';

/** A ui-library/v1 manifest (schema/ui-library.schema.json): a ui@1 component library. */
export interface UiLibraryManifest {
  spec: 'ui-library/v1';
  id: string;
  version: string;
  description?: string;
  format?: string;
  schema: Record<string, unknown>;
  tree?: { component?: string; children?: string[] };
  components?: Record<string, { description?: string; fallback?: string }>;
}

type Problem = { code: DiagnosticCode; message: string };
const SCHEMA_FILES = ['schema.json', 'schema.yaml', 'schema.yml'];
const LIBRARY_FILES = ['library.yaml', 'library.yml', 'library.json'];

function document(content: Content, names: readonly string[], raw: string): unknown {
  const data = names.map((name) => contentFile(content, name)).find((d) => d !== undefined);
  if (!data) throw new Error(`${raw} has no ${names.join(' or ')}`);
  const parsed = parseYaml(new TextDecoder().decode(data));
  if (parsed.diagnostics.length > 0) throw new Error(`${raw}: ${parsed.diagnostics[0]!.message}`);
  return parsed.value;
}

/** Read an output schema part (a JSON or YAML file, or a directory with schema.json) and compile it. Throws with a readable message. */
export function readOutputSchema(content: Content, raw: string): { schema: Record<string, unknown>; validate: ValidateFunction } {
  const schema = document(content, SCHEMA_FILES, raw);
  if (!isObject(schema) && typeof schema !== 'boolean') throw new Error(`${raw} is not a JSON Schema`);
  try {
    return { schema: isObject(schema) ? schema : {}, validate: compileForeignSchema(schema) };
  } catch (error) {
    throw new Error(`${raw} does not compile: ${(error as Error).message}`);
  }
}

/** Read a ui-library/v1 part and compile its tree schema. `version` is the version it resolved to, for registry references. Throws with a readable message. */
export function readUiLibrary(content: Content, ref: Reference, version: string | undefined): { library: UiLibraryManifest; validate: ValidateFunction } {
  const manifest = document(content, LIBRARY_FILES, ref.raw);
  if (!validateUiLibrarySchema(manifest)) {
    const issues = schemaIssues(validateUiLibrarySchema.errors).map((i) => `${i.pointer || '/'} ${i.message}`);
    throw new Error(`${ref.raw}: invalid ui-library/v1 manifest: ${issues.join('; ')}`);
  }
  const library = manifest as UiLibraryManifest;
  if (ref.scheme === 'registry' && library.id !== ref.name) throw new Error(`${ref.raw} resolved to library "${library.id}", not "${ref.name}"`);
  if (version !== undefined && library.version !== version) throw new Error(`${ref.raw} resolved to version ${version} but its manifest says ${library.version}`);
  try {
    return { library, validate: compileForeignSchema(library.schema) };
  } catch (error) {
    throw new Error(`${ref.raw}: the tree schema does not compile: ${(error as Error).message}`);
  }
}

/** Whether a declared extension is ui@1. */
export function isUiExtension(info: ExtensionInfo): boolean {
  return info.id === 'ui' && info.version.split('.')[0] === '1';
}

/** Resolve a reference for a check; resolution failures are reported where the reference itself is checked, so they return undefined here. */
async function tryResolve(raw: string, kind: 'schemas' | 'ui-lib', context: ResolveContext, lock: Lock | undefined) {
  const parsed = parseReference(raw, { kind });
  if (!parsed.ok) return undefined;
  if (parsed.ref.scheme === 'file' ? context.baseDir === undefined : context.registry === undefined) return undefined;
  try {
    return { ref: parsed.ref, resolved: await resolvePinned(parsed.ref, context, lock, { pinFiles: true }) };
  } catch (error) {
    if (error instanceof ResolveError) return undefined;
    throw error;
  }
}

/**
 * The `output` checks (agent/v1 §5.4): one schema for kind json, ui@1 declared for kind ui,
 * schemas that compile, and a ui.library that is a valid component library.
 */
export async function outputProblems(
  doc: Record<string, unknown>,
  extensions: readonly ExtensionInfo[],
  context: ResolveContext,
  lock: Lock | undefined,
): Promise<(Problem & { pointer: string })[]> {
  const problems: (Problem & { pointer: string })[] = [];
  const add = (code: DiagnosticCode, pointer: string, message: string) => problems.push({ code, pointer, message });
  const ui = extensions.some(isUiExtension);

  if (ui && isObject(doc.ui) && typeof doc.ui.library === 'string') {
    const part = await tryResolve(doc.ui.library, 'ui-lib', context, lock);
    if (part) {
      try {
        readUiLibrary(part.resolved.content, part.ref, part.resolved.version);
      } catch (error) {
        add('output-schema', '/ui/library', (error as Error).message);
      }
    }
  }

  const output = doc.output;
  if (!isObject(output)) return problems;
  if (output.kind === 'ui') {
    if (!ui) add('output-kind', '/output/kind', 'kind: ui answers with components from the ui@1 extension\'s library; declare ui@1 in extensions');
    for (const key of ['schema', 'schema_ref', 'text']) {
      if (key in output) add('output-kind', `/output/${key}`, `${key} is for kind: json; a kind: ui answer's schema is the library's (ui.library)`);
    }
    return problems;
  }
  if ('schema' in output === 'schema_ref' in output) {
    add('output-schema', '/output', 'set exactly one of schema and schema_ref');
    return problems;
  }
  if ('schema' in output) {
    try {
      compileForeignSchema(output.schema);
    } catch (error) {
      add('output-schema', '/output/schema', `the schema does not compile: ${(error as Error).message}`);
    }
  } else if (typeof output.schema_ref === 'string') {
    const part = await tryResolve(output.schema_ref, 'schemas', context, lock);
    if (part) {
      try {
        readOutputSchema(part.resolved.content, output.schema_ref);
      } catch (error) {
        add('output-schema', '/output/schema_ref', (error as Error).message);
      }
    }
  }
  return problems;
}
