import {
  contentFile,
  parseReference,
  parseYaml,
  resolvePinned,
  ResolveError,
  validateAgent,
  type Content,
  type Diagnostic,
  type DiagnosticCode,
  type HandlerCatalog,
  type Lock,
  type Reference,
  type RegistryResolver,
  type Resolved,
} from 'crewcompose';

type Json = Record<string, unknown>;

export const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
export const decode = (data: Uint8Array) => new TextDecoder().decode(data);

/** What resolving one agent document carries: where references resolve from, and the problems found so far. */
export interface ResolveState {
  registry: RegistryResolver | undefined;
  handlers: HandlerCatalog | undefined;
  lock: Lock | undefined;
  baseDir: string | undefined;
  file: string | undefined;
  diagnostics: Diagnostic[];
}

/** Resolve a reference held to the lock, reporting failures as diagnostics. */
export async function fetchPart(state: ResolveState, raw: string, pointer: string, kind: Parameters<typeof parseReference>[1]): Promise<{ ref: Reference; resolved: Resolved } | undefined> {
  const parsed = parseReference(raw, kind);
  if (!parsed.ok) {
    state.diagnostics.push({ code: parsed.code, pointer, message: parsed.message });
    return undefined;
  }
  try {
    const resolved = await resolvePinned(parsed.ref, { baseDir: state.baseDir, registry: state.registry }, state.lock, { pinFiles: true });
    return { ref: parsed.ref, resolved };
  } catch (error) {
    if (!(error instanceof ResolveError)) throw error;
    const code: DiagnosticCode =
      error.code === 'integrity-mismatch' ? 'integrity-mismatch' : error.code === 'file-escape' ? 'file-escape' : 'reference-unresolved';
    state.diagnostics.push({ code, pointer, message: error.message });
    return undefined;
  }
}

/** Read and parse a YAML part document (`toolset.yaml`, `guardset.yaml`, `server.yaml`), checking its `spec`. */
export function partDocument(state: ResolveState, content: Content, fileName: string, spec: string, raw: string, pointer: string): Json | undefined {
  const data = contentFile(content, fileName);
  if (!data) {
    state.diagnostics.push({ code: 'reference-unresolved', pointer, message: `${raw} has no ${fileName}` });
    return undefined;
  }
  const parsed = parseYaml(decode(data));
  if (parsed.diagnostics.length > 0 || !isObject(parsed.value)) {
    state.diagnostics.push({ code: 'yaml', pointer, message: `${raw}: ${parsed.diagnostics[0]?.message ?? 'not a mapping'}` });
    return undefined;
  }
  if (parsed.value.spec !== spec) {
    state.diagnostics.push({ code: 'schema', pointer, message: `${raw}: expected spec: ${spec}` });
    return undefined;
  }
  return parsed.value;
}

/** Check a fragment of a part against the agent/v1 rules by validating it inside a minimal agent document. */
export async function checkFragment(state: ResolveState, fragment: Json, raw: string, pointer: string): Promise<boolean> {
  const result = await validateAgent({ spec: 'agent/v1', name: 'part', prompt: 'part', ...fragment }, { handlers: state.handlers });
  for (const d of result.diagnostics) {
    state.diagnostics.push({ code: d.code, pointer, message: `${raw}${d.pointer}: ${d.message}` });
  }
  return result.valid;
}
