import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import {
  checkParamTemplates,
  contentFile,
  CORE_EVENTS,
  normaliseCondition,
  parseLock,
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
} from 'agentspec';
import { parseContextPolicy } from './context.ts';
import { AgentLoadError } from './errors.ts';
import { parseFallbackRule } from './fallback.ts';
import { parseLimits } from './limits.ts';
import { resolveOutput } from './output-load.ts';
import { resolveIo } from './media.ts';
import { SUBJECT_KEYS } from './policy.ts';
import type {
  ExtensionSpec,
  HandlerEntry,
  JsonSchema,
  Match,
  McpServerSpec,
  Metadata,
  ModelPreferences,
  Reasoning,
  RemoteSpec,
  ResolvedAgent,
  SkillSpec,
  ToolSpec,
} from './types.ts';

export interface LoadOptions {
  /** Resolves registry references (`skills://`, `ext://`, ...). */
  registry?: RegistryResolver | undefined;
  /** The handlers the host registers. Unknown handler names fail the load. */
  handlers?: HandlerCatalog | undefined;
  /**
   * The lock to hold references to. By default the lock file next to the agent
   * file (`config.yaml` → `config.lock`) is used when it exists; `false` ignores it.
   */
  lock?: Lock | false | undefined;
}

type Json = Record<string, unknown>;
type Conditional = Pick<HandlerEntry, 'when' | 'optional'>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const decode = (data: Uint8Array) => new TextDecoder().decode(data);
/** An entry's `when:` (validated already) in structured form, and a guard's `optional:`. */
const conditional = (entry: Json): Conditional => ({
  ...(entry.when !== undefined ? { when: normaliseCondition(entry.when) } : {}),
  ...(entry.optional === true ? { optional: true } : {}),
});

/** The lock file for an agent file: same directory and base name, extension `.lock`. */
export function lockPathFor(agentPath: string): string {
  const absolute = resolve(agentPath);
  return join(dirname(absolute), `${basename(absolute, extname(absolute))}.lock`);
}

/**
 * Load an agent file: validate it (schema, references, extensions, handlers, secrets),
 * then resolve every reference, held to the lock, into a {@link ResolvedAgent}.
 * Throws {@link AgentLoadError} with every problem when the file cannot be loaded.
 */
export async function loadAgent(path: string, options: LoadOptions = {}): Promise<ResolvedAgent> {
  return load(resolve(path), options, []);
}

/** Load an agent from an already parsed document. `file:` references resolve from `baseDir`. */
export async function loadAgentDocument(
  doc: unknown,
  options: LoadOptions & { baseDir?: string | undefined } = {},
): Promise<ResolvedAgent> {
  const lock = options.lock === false ? undefined : options.lock;
  return resolveDocument(doc, { ...options, lock }, undefined, options.baseDir, []);
}

async function load(path: string, options: LoadOptions, stack: string[]): Promise<ResolvedAgent> {
  if (stack.includes(path)) {
    throw new AgentLoadError(path, [{ code: 'invalid-reference', pointer: '', message: `sub-agent cycle: ${[...stack, path].join(' → ')}` }]);
  }
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new AgentLoadError(path, [{ code: 'file-not-found', pointer: '', message: (error as Error).message }]);
  }
  const parsed = parseYaml(text);
  if (parsed.diagnostics.length > 0) throw new AgentLoadError(path, parsed.diagnostics);

  let lock: Lock | undefined;
  if (options.lock !== false) {
    lock = options.lock;
    const lockPath = lockPathFor(path);
    if (lock === undefined && existsSync(lockPath)) {
      try {
        lock = parseLock(await readFile(lockPath, 'utf8'));
      } catch (error) {
        throw new AgentLoadError(path, [{ code: 'integrity-mismatch', pointer: '', message: `${lockPath}: ${(error as Error).message}` }]);
      }
    }
  }
  try {
    return await resolveDocument(parsed.value, { ...options, lock }, path, dirname(path), [...stack, path]);
  } catch (error) {
    if (!(error instanceof AgentLoadError) || error.file !== path) throw error;
    const located = error.diagnostics.map((d) => {
      const pos = parsed.locate(d.pointer);
      return pos ? { ...d, line: pos.line, column: pos.column } : d;
    });
    throw new AgentLoadError(path, located);
  }
}

interface ResolveState {
  registry: RegistryResolver | undefined;
  handlers: HandlerCatalog | undefined;
  lock: Lock | undefined;
  baseDir: string | undefined;
  file: string | undefined;
  diagnostics: Diagnostic[];
}

async function resolveDocument(
  doc: unknown,
  options: { registry?: RegistryResolver | undefined; handlers?: HandlerCatalog | undefined; lock?: Lock | undefined },
  file: string | undefined,
  baseDir: string | undefined,
  stack: string[],
): Promise<ResolvedAgent> {
  const validation = await validateAgent(doc, { baseDir, registry: options.registry, handlers: options.handlers, lock: options.lock, ignoreEvals: true });
  if (!validation.valid) throw new AgentLoadError(file, validation.diagnostics);
  const agent = doc as Json;
  const state: ResolveState = {
    registry: options.registry,
    handlers: options.handlers,
    lock: options.lock,
    baseDir,
    file,
    diagnostics: [],
  };

  const prompt = typeof agent.prompt === 'string' ? agent.prompt : await resolvePrompt(state, String(agent.prompt_ref), Object.keys(isObject(agent.params) ? agent.params : {}));
  const extensions: ExtensionSpec[] = validation.extensions.map((info) => ({
    ref: info.ref,
    id: info.id,
    version: info.version,
    events: info.events,
    blocks: Object.fromEntries(info.blocks.filter((key) => Object.hasOwn(agent, key)).map((key) => [key, agent[key]])),
  }));
  const tools = await resolveTools(state, agent.tools, options, stack);
  const mcp = await resolveMcp(state, agent.mcp);
  const skills = await resolveSkills(state, agent.skills);
  const guards = await resolveHandlers(state, agent.guards, 'guards');
  const hooks = await resolveHandlers(state, agent.hooks, 'hooks');
  const output = await resolveOutput(agent, extensions, (raw, pointer, kind) => fetchPart(state, raw, pointer, { kind }), state.diagnostics);
  if (state.diagnostics.length > 0) throw new AgentLoadError(file, state.diagnostics);

  const resolved: ResolvedAgent = {
    name: String(agent.name),
    prompt: prompt ?? '',
    ...(typeof agent.prompt_ref === 'string' ? { promptRef: agent.prompt_ref } : {}),
    io: resolveIo(agent.io),
    params: (isObject(agent.params) ? agent.params : {}) as Record<string, JsonSchema>,
    tools,
    mcp,
    skills,
    hooks,
    guards,
    extensions,
    events: [...CORE_EVENTS, ...extensions.flatMap((e) => e.events)],
  };
  if (file !== undefined) resolved.path = file;
  if (typeof agent.version === 'string') resolved.version = agent.version;
  if (typeof agent.description === 'string') resolved.description = agent.description;
  if (isObject(agent.model)) resolved.model = modelPreferences(agent.model);
  if (isObject(agent.metadata)) resolved.metadata = agent.metadata as unknown as Metadata;
  const limits = parseLimits(agent.limits);
  if (limits) resolved.limits = limits;
  if (output) resolved.output = output;
  if (options.lock !== undefined) resolved.lock = options.lock;
  return resolved;
}

function modelPreferences(model: Json): ModelPreferences {
  const prefs: ModelPreferences = { prefer: Array.isArray(model.prefer) ? model.prefer.map(String) : [] };
  if (typeof model.reasoning === 'string') prefs.reasoning = model.reasoning as Reasoning;
  if (model.min_context !== undefined) prefs.minContext = parseContext(model.min_context as number | string);
  if (Array.isArray(model.fallback)) prefs.fallback = model.fallback.filter(isObject).map((rule) => parseFallbackRule(rule, parseContext));
  if (isObject(model.context)) prefs.context = parseContextPolicy(model.context, parseContext);
  return prefs;
}

/** `200k` → 200000, `1m` → 1000000; integers pass through. */
export function parseContext(value: number | string): number {
  if (typeof value === 'number') return value;
  const match = /^([1-9][0-9]*)([kKmM]?)$/.exec(value);
  if (!match) return Number.NaN;
  const unit = match[2]!.toLowerCase();
  return Number(match[1]) * (unit === 'k' ? 1_000 : unit === 'm' ? 1_000_000 : 1);
}

/** Resolve a reference held to the lock, reporting failures as diagnostics. */
async function fetchPart(state: ResolveState, raw: string, pointer: string, kind: Parameters<typeof parseReference>[1]): Promise<{ ref: Reference; resolved: Resolved } | undefined> {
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
function partDocument(state: ResolveState, content: Content, fileName: string, spec: string, raw: string, pointer: string): Json | undefined {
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
async function checkFragment(state: ResolveState, fragment: Json, raw: string, pointer: string): Promise<boolean> {
  const result = await validateAgent({ spec: 'agent/v1', name: 'part', prompt: 'part', ...fragment }, { handlers: state.handlers });
  for (const d of result.diagnostics) {
    state.diagnostics.push({ code: d.code, pointer, message: `${raw}${d.pointer}: ${d.message}` });
  }
  return result.valid;
}

async function resolvePrompt(state: ResolveState, raw: string, params: string[]): Promise<string | undefined> {
  const part = await fetchPart(state, raw, '/prompt_ref', { kind: 'prompts' });
  if (!part) return undefined;
  const data = contentFile(part.resolved.content, 'prompt.md');
  if (!data) {
    state.diagnostics.push({ code: 'reference-unresolved', pointer: '/prompt_ref', message: `${raw} has no prompt.md` });
    return undefined;
  }
  const text = decode(data);
  checkParamTemplates(text, params, '/prompt_ref', (code, pointer, message) => state.diagnostics.push({ code, pointer, message: `${raw}: ${message}` }));
  return text;
}

async function resolveTools(
  state: ResolveState,
  tools: unknown,
  options: { registry?: RegistryResolver | undefined; handlers?: HandlerCatalog | undefined },
  stack: string[],
): Promise<ToolSpec[]> {
  if (!isObject(tools)) return [];
  const out: ToolSpec[] = [];
  const origin = new Map<string, string>();
  const add = (tool: ToolSpec, pointer: string) => {
    const other = origin.get(tool.name);
    if (other !== undefined) {
      state.diagnostics.push({ code: 'schema', pointer, message: `tool "${tool.name}" is defined twice (${other} and ${tool.source})` });
      return;
    }
    origin.set(tool.name, tool.source);
    out.push(tool);
  };

  for (const [name, entry] of Object.entries(tools)) {
    if (!isObject(entry)) continue;
    const pointer = `/tools/${name}`;
    if (typeof entry.use === 'string') {
      const part = await fetchPart(state, entry.use, `${pointer}/use`, { kind: 'toolsets' });
      if (!part) continue;
      const set = partDocument(state, part.resolved.content, 'toolset.yaml', 'toolset/v1', entry.use, `${pointer}/use`);
      if (!set || !(await checkFragment(state, { tools: set.tools }, entry.use, `${pointer}/use`))) continue;
      for (const [setName, setTool] of Object.entries(isObject(set.tools) ? set.tools : {})) {
        if (!isObject(setTool) || setTool.type !== 'function') {
          state.diagnostics.push({
            code: 'schema',
            pointer: `${pointer}/use`,
            message: `${entry.use}: tool "${setName}" must be a function tool (tool sets do not nest, and agent tools in tool sets are not supported here)`,
          });
          continue;
        }
        add({ ...functionTool(setName, setTool, entry.use), ...conditional(entry) }, `${pointer}/use`);
      }
    } else if (entry.type === 'function') {
      add({ ...functionTool(name, entry, pointer), ...conditional(entry) }, pointer);
    } else if (entry.type === 'agent' && isObject(entry.remote)) {
      add({ kind: 'remote', name, description: String(entry.description), remote: remoteSpec(entry.remote), source: pointer, ...conditional(entry) }, pointer);
    } else if (entry.type === 'agent' && typeof entry.ref === 'string') {
      const part = await fetchPart(state, entry.ref, `${pointer}/ref`, { fileOnly: true });
      if (!part || part.ref.scheme !== 'file' || state.baseDir === undefined) continue;
      const subPath = resolve(state.baseDir, part.ref.path);
      try {
        const agent = await load(subPath, { registry: options.registry, handlers: options.handlers }, stack);
        add({ kind: 'agent', name, description: String(entry.description), agent, source: pointer, ...conditional(entry) }, pointer);
      } catch (error) {
        if (!(error instanceof AgentLoadError)) throw error;
        state.diagnostics.push({ code: 'reference-unresolved', pointer: `${pointer}/ref`, message: error.message });
      }
    }
  }
  return out;
}

function functionTool(name: string, entry: Json, source: string): ToolSpec {
  return {
    kind: 'function',
    name,
    description: String(entry.description),
    parameters: isObject(entry.parameters) ? entry.parameters : { type: 'object', properties: {} },
    source,
  };
}

/** `30s` → 30000; `500ms`, `15m` and `2h` likewise. */
export function parseDuration(value: string): number {
  const match = /^([1-9][0-9]*)(ms|s|m|h)$/.exec(value);
  if (!match) return Number.NaN;
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[match[2] as 'ms' | 's' | 'm' | 'h'];
  return Number(match[1]) * unit;
}

/** A validated `remote:` block as a {@link RemoteSpec}. */
export function remoteSpec(remote: Json): RemoteSpec {
  const spec: RemoteSpec = { protocol: remote.protocol as RemoteSpec['protocol'], headers: stringMap(remote.headers) };
  if (typeof remote.card === 'string') spec.card = remote.card;
  if (typeof remote.url === 'string') spec.url = remote.url;
  if (typeof remote.tool === 'string') spec.tool = remote.tool;
  if (isObject(remote.auth) && typeof remote.auth.bearer === 'string') spec.bearer = remote.auth.bearer;
  if (typeof remote.timeout === 'string') spec.timeoutMs = parseDuration(remote.timeout);
  return spec;
}

function stringMap(value: unknown): Record<string, string> {
  return isObject(value) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, String(v)])) : {};
}

function serverSpec(name: string, server: Json): McpServerSpec {
  if (typeof server.url === 'string') {
    return { name, transport: 'http', url: server.url, headers: stringMap(server.headers) };
  }
  return {
    name,
    transport: 'stdio',
    command: String(server.command),
    args: Array.isArray(server.args) ? server.args.map(String) : [],
    env: stringMap(server.env),
  };
}

async function resolveMcp(state: ResolveState, mcp: unknown): Promise<McpServerSpec[]> {
  if (!isObject(mcp)) return [];
  const out: McpServerSpec[] = [];
  for (const [name, entry] of Object.entries(mcp)) {
    if (!isObject(entry)) continue;
    let spec: McpServerSpec;
    if (typeof entry.ref === 'string') {
      const pointer = `/mcp/${name}/ref`;
      const part = await fetchPart(state, entry.ref, pointer, { kind: 'mcp' });
      if (!part) continue;
      const doc = partDocument(state, part.resolved.content, 'server.yaml', 'mcp/v1', entry.ref, pointer);
      if (!doc) continue;
      const server = doc.server;
      if (!isObject(server) || 'ref' in server || 'tools' in server) {
        state.diagnostics.push({ code: 'schema', pointer, message: `${entry.ref}: server must be a remote or local server entry without ref or tools` });
        continue;
      }
      if (!(await checkFragment(state, { mcp: { [name]: server } }, entry.ref, pointer))) continue;
      spec = { ...serverSpec(name, server), ref: entry.ref };
    } else {
      spec = serverSpec(name, entry);
    }
    if (Array.isArray(entry.tools)) spec.tools = entry.tools.map(String);
    if (entry.when !== undefined) spec.when = normaliseCondition(entry.when);
    out.push(spec);
  }
  return out;
}

/** Name and description from a SKILL.md front matter block, if it has one. */
export function skillFrontMatter(text: string): { name?: string; description?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return {};
  const parsed = parseYaml(match[1]!);
  if (parsed.diagnostics.length > 0 || !isObject(parsed.value)) return {};
  const out: { name?: string; description?: string } = {};
  if (typeof parsed.value.name === 'string') out.name = parsed.value.name;
  if (typeof parsed.value.description === 'string') out.description = parsed.value.description;
  return out;
}

async function resolveSkills(state: ResolveState, skills: unknown): Promise<SkillSpec[]> {
  if (!Array.isArray(skills)) return [];
  const out: SkillSpec[] = [];
  for (const [i, item] of skills.entries()) {
    // A skill is a reference, or { ref, when }.
    const raw = isObject(item) ? item.ref : item;
    if (typeof raw !== 'string') continue;
    const part = await fetchPart(state, raw, isObject(item) ? `/skills/${i}/ref` : `/skills/${i}`, { kind: 'skills' });
    if (!part) continue;
    const { content } = part.resolved;
    const files: ReadonlyMap<string, Uint8Array> = content.type === 'tree' ? content.files : new Map([['SKILL.md', content.data]]);
    const skillMd = files.get('SKILL.md');
    const front = skillMd ? skillFrontMatter(decode(skillMd)) : {};
    const fallback = part.ref.scheme === 'registry' ? part.ref.name : basename(part.ref.path).replace(/\.md$/i, '');
    const spec: SkillSpec = { name: front.name ?? fallback, ref: raw, integrity: part.resolved.integrity, files };
    if (front.description !== undefined) spec.description = front.description;
    if (isObject(item)) Object.assign(spec, conditional(item));
    out.push(spec);
  }
  return out;
}

function normaliseMatch(match: unknown): Match | undefined {
  if (!isObject(match)) return undefined;
  const out: Match = {};
  for (const key of SUBJECT_KEYS) {
    const value = match[key];
    if (typeof value === 'string') out[key] = [value];
    else if (Array.isArray(value)) out[key] = value.map(String);
  }
  return out;
}

export function handlerEntry(entry: Json, source: string): HandlerEntry {
  const out: HandlerEntry = { handler: String(entry.handler), with: isObject(entry.with) ? entry.with : {}, source };
  const match = normaliseMatch(entry.match);
  if (match) out.match = match;
  return Object.assign(out, conditional(entry));
}

async function resolveHandlers(state: ResolveState, section: unknown, kind: 'hooks' | 'guards'): Promise<Record<string, HandlerEntry[]>> {
  if (!isObject(section)) return {};
  const out: Record<string, HandlerEntry[]> = {};
  for (const [event, entries] of Object.entries(section)) {
    if (!Array.isArray(entries)) continue;
    const list: HandlerEntry[] = [];
    for (const [i, entry] of entries.entries()) {
      if (!isObject(entry)) continue;
      const pointer = `/${kind}/${event}/${i}`;
      if (typeof entry.use !== 'string') {
        list.push(handlerEntry(entry, pointer));
        continue;
      }
      const part = await fetchPart(state, entry.use, `${pointer}/use`, { kind: 'guardsets' });
      if (!part) continue;
      const set = partDocument(state, part.resolved.content, 'guardset.yaml', 'guardset/v1', entry.use, `${pointer}/use`);
      if (!set) continue;
      const setEntries = isObject(set.guards) ? set.guards[event] : undefined;
      if (!Array.isArray(setEntries) || setEntries.length === 0) {
        state.diagnostics.push({ code: 'schema', pointer: `${pointer}/use`, message: `${entry.use} has no guards for ${event}` });
        continue;
      }
      if (setEntries.some((e) => isObject(e) && 'use' in e)) {
        state.diagnostics.push({ code: 'schema', pointer: `${pointer}/use`, message: `${entry.use}: guard sets cannot use other guard sets` });
        continue;
      }
      // Checked under a core event so extension events validate too; only entry shape and handlers matter here.
      if (!(await checkFragment(state, { guards: { before_turn: setEntries } }, entry.use, `${pointer}/use`))) continue;
      // The use entry's when: and optional: apply to each guard the set adds.
      for (const setEntry of setEntries) list.push({ ...handlerEntry(setEntry as Json, entry.use), ...conditional(entry) });
    }
    out[event] = list;
  }
  return out;
}
