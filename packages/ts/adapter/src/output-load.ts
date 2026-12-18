import { readOutputSchema, readUiLibrary, type Diagnostic, type Reference, type Resolved } from 'crewcompose';
import type { ExtensionSpec, JsonSchema, OutputSpec } from './types.ts';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Resolves one reference held to the lock, reporting a failure as a diagnostic (load.ts's `fetchPart`). */
export type FetchPart = (raw: string, pointer: string, kind: 'schemas' | 'ui-lib') => Promise<{ ref: Reference; resolved: Resolved } | undefined>;

/**
 * The agent's `output:` (§5.4) as an {@link OutputSpec}: a kind json schema read inline or
 * from its `schema_ref`, or for kind ui the ui@1 block's component library, resolved and
 * compiled. The document has been validated, so only resolution can fail here.
 */
export async function resolveOutput(agent: Json, extensions: readonly ExtensionSpec[], fetch: FetchPart, diagnostics: Diagnostic[]): Promise<OutputSpec | undefined> {
  const output = agent.output;
  if (!isObject(output)) return undefined;
  const base = {
    require: output.require !== false,
    retries: isObject(output.on_invalid) && typeof output.on_invalid.retries === 'number' ? output.on_invalid.retries : 1,
  };
  const fail = (pointer: string, message: string) => diagnostics.push({ code: 'output-schema', pointer, message });

  if (output.kind === 'ui') {
    const block = extensions.find((e) => e.id === 'ui')?.blocks.ui;
    if (!isObject(block) || typeof block.library !== 'string') {
      diagnostics.push({ code: 'output-kind', pointer: '/output/kind', message: 'kind: ui needs a ui block with a library' });
      return undefined;
    }
    const part = await fetch(block.library, '/ui/library', 'ui-lib');
    if (!part) return undefined;
    try {
      const { library } = readUiLibrary(part.resolved.content, part.ref, part.resolved.version);
      return {
        kind: 'ui',
        ...base,
        library: { ref: block.library, url: part.resolved.url, integrity: part.resolved.integrity, manifest: library },
        ...(Array.isArray(block.components) ? { components: block.components.map(String) } : {}),
        fallback: block.fallback === 'markdown' || block.fallback === 'omit' ? block.fallback : 'text',
        maxBytes: typeof block.max_bytes === 'number' ? block.max_bytes : 65_536,
      };
    } catch (error) {
      fail('/ui/library', (error as Error).message);
      return undefined;
    }
  }

  let schema: JsonSchema;
  if (typeof output.schema_ref === 'string') {
    const part = await fetch(output.schema_ref, '/output/schema_ref', 'schemas');
    if (!part) return undefined;
    try {
      schema = readOutputSchema(part.resolved.content, output.schema_ref).schema;
    } catch (error) {
      fail('/output/schema_ref', (error as Error).message);
      return undefined;
    }
  } else {
    schema = isObject(output.schema) ? output.schema : {};
  }
  return { kind: 'json', ...base, schema, ...(typeof output.text === 'string' ? { text: output.text } : {}) };
}
