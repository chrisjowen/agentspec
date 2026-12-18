/**
 * Validates every YAML example on the site with the reference validator, so the docs
 * cannot show a config.yaml that crewcompose would reject.
 *
 * Each ```yaml block in src/content/docs (the generated pages excepted), and each YAML
 * file in src/examples, is checked:
 *
 * - `spec: agent/v1` documents are validated as written.
 * - Fragments whose top-level keys are all core keys (`tools:`, `guards:` ...) are
 *   validated inside a minimal agent (`spec`, `name` and `prompt` added when missing).
 * - `spec: crew/v1` and `spec: crew/v2` documents are validated as written (use `base=` for their `file:` members).
 * - `spec: extension/v1` manifests are served from an in-memory `docs` registry, so a
 *   page can declare `ext://docs/<id>@1` and validate an agent that uses it.
 * - `spec: pattern/v1` manifests are served the same way as `pattern://docs/<id>`, and
 *   checked by validating a minimal crew that uses them.
 * - `spec: ui-library/v1` component libraries are served as `ui-lib://docs/<id>`, and checked
 *   by validating a minimal agent that answers with them (`ui@1`, `output: { kind: ui }`).
 * - `spec: handlers/v1` catalogues must parse, and `spec: knowledge/v1` manifests must match their schema.
 * - `spec: evals/v1` suites are validated on their own (schema, case ids, judge handlers);
 *   checks against the subject (starters, doubles, params) need an agent file, which a block lacks.
 * - Tool set, guard set and MCP server parts are checked as the `tools`, `guards` or
 *   `mcp` entry they expand into.
 *
 * Code-fence meta controls a block: `check=skip` leaves it out (say why next to it),
 * `expect=<code>[,<code>]` requires exactly those diagnostic codes, and
 * `base=<repo-relative dir>` sets the directory `file:` references resolve from.
 * Handler names are checked against examples/handlers.yaml and registry references
 * against the sample registry/ (default registry `crewcompose`).
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CORE_KEYS,
  DirectoryRegistry,
  MemoryRegistry,
  parseHandlerCatalog,
  parseYaml,
  validateAgent,
  validateDocument,
  validateKnowledgeSchema,
  type HandlerCatalog,
  type RegistryResolver,
} from 'crewcompose';

const SITE = join(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = join(SITE, '..');
const DOCS = join(SITE, 'src/content/docs');
const GENERATED = new Set(['reference/fields.md', 'reference/specification.md', 'reference/crew-specification.md', 'reference/workflow-specification.md', 'reference/evals-specification.md']);
const CORE: ReadonlySet<string> = new Set(CORE_KEYS);

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

interface Block {
  file: string;
  line: number;
  meta: Record<string, string>;
  text: string;
}

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (/\.mdx?$/.test(entry.name)) yield path;
  }
}

/** The ```yaml fences of one page, with their meta options. */
function blocks(path: string): Block[] {
  const file = relative(DOCS, path);
  const lines = readFileSync(path, 'utf8').split('\n');
  const out: Block[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^(\s*)(`{3,}|~{3,})ya?ml\b(.*)$/.exec(lines[i]!);
    if (!open) continue;
    const [, indent, fence, rest] = open as unknown as [string, string, string, string];
    const meta: Record<string, string> = {};
    for (const [, key, value] of rest.matchAll(/(\w+)=("[^"]*"|\S+)/g)) meta[key!] = value!.replace(/^"|"$/g, '');
    const body: string[] = [];
    let j = i + 1;
    for (; j < lines.length && lines[j]!.trim() !== fence; j++) body.push(lines[j]!.slice(indent!.length));
    out.push({ file, line: i + 1, meta, text: body.join('\n') });
    i = j;
  }
  return out;
}

/** Serves manifests declared on the page as ext://docs/<id>, and everything else from registry/. */
class DocsRegistry implements RegistryResolver {
  readonly memory = new MemoryRegistry({});
  readonly directory = new DirectoryRegistry(join(ROOT, 'registry'), { defaultRegistry: 'crewcompose' });
  resolve(ref: Parameters<RegistryResolver['resolve']>[0]) {
    return ref.registry === 'docs' ? this.memory.resolve(ref) : this.directory.resolve(ref);
  }
}

const handlers = (() => {
  const parsed = parseYaml(readFileSync(join(ROOT, 'examples/handlers.yaml'), 'utf8'));
  const { catalog } = parseHandlerCatalog(parsed.value);
  if (!catalog) throw new Error('examples/handlers.yaml is not a valid handlers/v1 catalogue');
  return catalog as HandlerCatalog;
})();

const failures: string[] = [];
let checked = 0;
let skipped = 0;
const empty = mkdtempSync(join(tmpdir(), 'crewcompose-site-'));

/** YAML files the site imports directly (the landing page's config.yaml). */
function* yamlFiles(dir: string): Generator<Block> {
  for (const entry of readdirSync(dir)) {
    if (/\.ya?ml$/.test(entry)) yield { file: relative(DOCS, join(dir, entry)), line: 1, meta: {}, text: readFileSync(join(dir, entry), 'utf8') };
  }
}

const pages: Block[][] = [...walk(DOCS)].filter((path) => !GENERATED.has(relative(DOCS, path))).map(blocks);
pages.push([...yamlFiles(join(SITE, 'src/examples'))]);

for (const pageBlocks of pages) {
  const registry = new DocsRegistry();
  const where = (b: Block) => `${b.file}:${b.line}`;

  // Manifests first, so agents on the same page can declare them.
  const parsedBlocks = pageBlocks.map((block) => ({ block, parsed: parseYaml(block.text) }));
  for (const { block, parsed } of parsedBlocks) {
    const doc = parsed.value;
    if (block.meta.check === 'skip' || !isObject(doc) || (doc.spec !== 'extension/v1' && doc.spec !== 'pattern/v1' && doc.spec !== 'ui-library/v1')) continue;
    if (typeof doc.id === 'string' && typeof doc.version === 'string') {
      if (doc.spec === 'extension/v1') registry.memory.entries[`ext://docs/${doc.id}`] = { [doc.version]: { 'extension.yaml': block.text } };
      else if (doc.spec === 'ui-library/v1') registry.memory.entries[`ui-lib://docs/${doc.id}`] = { [doc.version]: { 'library.yaml': block.text } };
      else registry.memory.entries[`pattern://docs/${doc.id}`] = { [doc.version]: { 'pattern.yaml': block.text } };
    }
  }

  for (const { block, parsed } of parsedBlocks) {
    if (block.meta.check === 'skip') {
      skipped++;
      continue;
    }
    checked++;
    const expected = (block.meta.expect ?? '').split(',').filter(Boolean).sort();
    if (parsed.diagnostics.length > 0) {
      if (expected.join() !== 'yaml') failures.push(`${where(block)}: not valid YAML: ${parsed.diagnostics.map((d) => d.message).join('; ')}`);
      continue;
    }
    const doc = parsed.value;
    if (!isObject(doc)) {
      failures.push(`${where(block)}: not a mapping; mark it check=skip if it is not an agent example`);
      continue;
    }

    if (doc.spec === 'handlers/v1') {
      const { catalog, issues } = parseHandlerCatalog(doc);
      if (!catalog) failures.push(`${where(block)}: invalid handlers/v1: ${issues.map((i) => `${i.pointer} ${i.message}`).join('; ')}`);
      continue;
    }

    if (doc.spec === 'evals/v1') {
      const result = await validateDocument(doc, { handlers });
      const codes = [...new Set(result.diagnostics.map((d) => d.code))].sort();
      if (codes.join() !== expected.join()) {
        const detail = result.diagnostics.map((d) => `  [${d.code}] ${d.pointer || '/'}: ${d.message}`).join('\n');
        failures.push(expected.length > 0 ? `${where(block)}: expected [${expected.join(', ')}], got [${codes.join(', ')}]\n${detail}` : `${where(block)}: invalid\n${detail}`);
      }
      continue;
    }

    let agent: Json;
    if (doc.spec === 'crew/v1' || doc.spec === 'crew/v2' || doc.spec === 'pattern/v1') {
      // A pattern manifest is proved by a minimal crew that uses it.
      const crew: Json =
        doc.spec === 'crew/v1' || doc.spec === 'crew/v2'
          ? doc
          : { spec: 'crew/v1', name: 'docs-example', pattern: `pattern://docs/${String(doc.id)}@${String(doc.version)}`, members: { a: { remote: { protocol: 'http', url: 'https://agents.example.com/a' } } } };
      if (doc.spec === 'pattern/v1' && doc.required === true) crew[String(doc.block)] = {};
      const baseDir = block.meta.base ? join(ROOT, block.meta.base) : empty;
      const result = await validateDocument(crew, { baseDir, registry, handlers });
      const codes = [...new Set(result.diagnostics.map((d) => d.code))].sort();
      if (codes.join() !== expected.join()) {
        const detail = result.diagnostics.map((d) => `  [${d.code}] ${d.pointer || '/'}: ${d.message}`).join('\n');
        failures.push(expected.length > 0 ? `${where(block)}: expected [${expected.join(', ')}], got [${codes.join(', ')}]\n${detail}` : `${where(block)}: invalid\n${detail}`);
      }
      continue;
    } else if (doc.spec === 'ui-library/v1') {
      agent = { spec: 'agent/v1', name: 'docs-example', prompt: 'x', extensions: ['ui@1'], ui: { library: `ui-lib://docs/${String(doc.id)}@${String(doc.version)}` }, output: { kind: 'ui' } };
    } else if (doc.spec === 'extension/v1') {
      // Prove the manifest loads by declaring it from a minimal agent.
      agent = { spec: 'agent/v1', name: 'docs-example', prompt: 'x', extensions: [`ext://docs/${String(doc.id)}@${String(doc.version)}`] };
    } else if (doc.spec === 'toolset/v1' || doc.spec === 'guardset/v1' || doc.spec === 'mcp/v1') {
      // Parts the runtime expands: check their body in the place it lands in an agent.
      const { spec: _spec, ...body } = doc;
      agent = { spec: 'agent/v1', name: 'docs-example', prompt: 'x' };
      if (doc.spec === 'mcp/v1') agent.mcp = { part: body.server };
      else Object.assign(agent, body);
    } else if (doc.spec === 'knowledge/v1') {
      if (!validateKnowledgeSchema(doc)) failures.push(`${where(block)}: knowledge manifest: ${JSON.stringify(validateKnowledgeSchema.errors)}`);
      continue;
    } else if (doc.spec === 'agent/v1' || doc.spec === undefined) {
      const unknown = Object.keys(doc).filter((k) => !CORE.has(k));
      if (doc.spec === undefined && unknown.length > 0 && !('extensions' in doc)) {
        failures.push(`${where(block)}: fragment has non-core keys (${unknown.join(', ')}); add spec: agent/v1, declare the extension, or mark it check=skip`);
        continue;
      }
      agent = { ...doc };
      agent.spec ??= 'agent/v1';
      agent.name ??= 'docs-example';
      if (!('prompt' in agent) && !('prompt_ref' in agent)) agent.prompt = 'You are an example.';
    } else {
      failures.push(`${where(block)}: unknown document spec ${String(doc.spec)}; mark it check=skip if it is not checkable`);
      continue;
    }

    const baseDir = block.meta.base ? join(ROOT, block.meta.base) : empty;
    const result = await validateAgent(agent, { baseDir, registry, handlers });
    const codes = [...new Set(result.diagnostics.map((d) => d.code))].sort();
    if (process.env.VERBOSE && expected.length > 0) console.log(where(block), result.diagnostics.map((d) => `[${d.code}] ${d.pointer}: ${d.message}`));
    if (codes.join() !== expected.join()) {
      const detail = result.diagnostics.map((d) => `  [${d.code}] ${d.pointer || '/'}: ${d.message}`).join('\n');
      failures.push(
        expected.length > 0
          ? `${where(block)}: expected [${expected.join(', ')}], got [${codes.join(', ')}]\n${detail}`
          : `${where(block)}: invalid\n${detail}`,
      );
    }
  }
}

rmSync(empty, { recursive: true, force: true });

if (failures.length > 0) {
  console.error(failures.join('\n'));
  console.error(`\n${failures.length} of ${checked} YAML examples failed (${skipped} skipped).`);
  process.exit(1);
}
console.log(`site:check-examples: ${checked} YAML examples valid (${skipped} skipped).`);
