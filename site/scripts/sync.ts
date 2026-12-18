/**
 * Generates the parts of the site that come from the repository's own sources, so the
 * docs cannot drift from them:
 *
 * - src/content/docs/reference/fields.md   field reference, from schema/*.schema.json
 * - src/content/docs/reference/specification.md   SPEC.md, verbatim apart from links
 * - src/content/docs/reference/crew-specification.md   CREW_SPEC.md, verbatim apart from links
 * - src/content/docs/reference/workflow-specification.md   WORKFLOW_SPEC.md, verbatim apart from links
 * - src/content/docs/reference/evals-specification.md   EVALS_SPEC.md, verbatim apart from links
 * - src/generated/data.json   capability matrices and crew capabilities (adapter READMEs), SPEC.md, CREW_SPEC.md and EVALS_SPEC.md tables
 *
 * Every output is gitignored and rebuilt by `moon run site:sync` before dev and build.
 * The script fails when a source is missing a part the site depends on.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE = join(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = join(SITE, '..');
const REPO_URL = 'https://github.com/chrisjowen/crewcompose/blob/main';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
const readJson = (path: string) => JSON.parse(read(path)) as Json;

function fail(message: string): never {
  console.error(`site:sync: ${message}`);
  process.exit(1);
}

function write(path: string, text: string) {
  const full = join(SITE, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  console.log(`site:sync: wrote ${path}`);
}

// ---------------------------------------------------------------- markdown tables

/** Parses the first pipe table after `startIndex` into rows of raw cell strings. */
function parseTable(lines: string[], startIndex: number): string[][] {
  let i = startIndex;
  while (i < lines.length && !lines[i]!.startsWith('|')) i++;
  const rows: string[][] = [];
  for (; i < lines.length && lines[i]!.startsWith('|'); i++) {
    const cells = splitRow(lines[i]!);
    if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
    rows.push(cells);
  }
  return rows;
}

/** Splits a table row on unescaped pipes that sit outside inline code. */
function splitRow(line: string): string[] {
  const cells: string[] = [];
  let cell = '';
  let inCode = false;
  for (let i = 1; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '`') inCode = !inCode;
    if (ch === '\\' && line[i + 1] === '|') {
      cell += '|';
      i++;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(cell.trim());
      cell = '';
      continue;
    }
    cell += ch;
  }
  return cells;
}

function tableUnderHeading(markdown: string, heading: string): string[][] {
  const lines = markdown.split('\n');
  const index = lines.findIndex((l) => l.trim() === heading);
  if (index < 0) fail(`heading "${heading}" not found`);
  const rows = parseTable(lines, index + 1);
  if (rows.length < 2) fail(`no table under "${heading}"`);
  return rows;
}

// ---------------------------------------------------------------- adapters

const ADAPTERS = [
  { id: 'deepagents-ts', harness: 'LangChain Deep Agents', language: 'TypeScript', package: '@crewcompose/adapter-deepagents', dir: 'packages/ts/adapter-deepagents', className: 'DeepAgentsAdapter' },
  { id: 'deepagents-py', harness: 'LangChain Deep Agents', language: 'Python', package: 'crewcompose-deepagents', dir: 'packages/py/crewcompose-deepagents', className: 'DeepAgentsAdapter' },
  { id: 'claude-agent-sdk-ts', harness: 'Claude Agent SDK', language: 'TypeScript', package: '@crewcompose/adapter-claude-agent-sdk', dir: 'packages/ts/adapter-claude-agent-sdk', className: 'ClaudeAgentSdkAdapter' },
  { id: 'claude-agent-sdk-py', harness: 'Claude Agent SDK', language: 'Python', package: 'crewcompose-claude-agent-sdk', dir: 'packages/py/crewcompose-claude-agent-sdk', className: 'ClaudeAgentSdkAdapter' },
  { id: 'pi-ts', harness: 'Pi coding agent', language: 'TypeScript', package: '@crewcompose/adapter-pi', dir: 'packages/ts/adapter-pi', className: 'PiAdapter' },
] as const;

const SUPPORT = new Set(['native', 'emulated', 'unsupported']);
const CREW_CAPABILITIES = ['native_subagents', 'parallel_sessions', 'structured_output', 'streaming', 'cost_reporting', 'delegate_usage_reporting'];

function capabilities() {
  let parts: string[] | undefined;
  return ADAPTERS.map((adapter) => {
    const readme = read(`${adapter.dir}/README.md`);
    const block = /<!-- capabilities:start -->\n([\s\S]*?)<!-- capabilities:end -->/.exec(readme)?.[1];
    if (!block) fail(`${adapter.dir}/README.md has no capabilities:start/end block`);
    const [header, ...body] = parseTable(block.split('\n'), 0);
    if (header?.join('|') !== 'Part|Support|How') fail(`${adapter.dir}/README.md: unexpected matrix header ${header?.join('|')}`);
    const rows = body.map(([part = '', support = '', how = '']) => {
      if (!SUPPORT.has(support)) fail(`${adapter.dir}/README.md: "${part}" has support "${support}"`);
      return { part, support, how };
    });
    const names = rows.map((r) => r.part);
    if (parts && names.join('\n') !== parts.join('\n')) fail(`${adapter.dir}/README.md: matrix rows differ from ${ADAPTERS[0].dir}`);
    parts ??= names;
    const crewBlock = /<!-- crew-capabilities:start -->\n([\s\S]*?)<!-- crew-capabilities:end -->/.exec(readme)?.[1];
    if (!crewBlock) fail(`${adapter.dir}/README.md has no crew-capabilities:start/end block`);
    const [, ...crewBody] = parseTable(crewBlock.split('\n'), 0);
    const crew = crewBody.map(([capability = '', supported = '', meaning = '']) => ({ capability: capability.replace(/`/g, ''), supported: supported === 'yes', meaning }));
    if (crew.map((c) => c.capability).join() !== CREW_CAPABILITIES.join()) fail(`${adapter.dir}/README.md: crew capabilities ${crew.map((c) => c.capability).join()} are not ${CREW_CAPABILITIES.join()}`);
    return { ...adapter, rows, crew };
  });
}

// ---------------------------------------------------------------- SPEC.md

const spec = read('SPEC.md');
const crewSpec = read('CREW_SPEC.md');
const workflowSpec = read('WORKFLOW_SPEC.md');
const evalsSpec = read('EVALS_SPEC.md');

function rowsToObjects(rows: string[][]) {
  const [header, ...body] = rows;
  return body.map((cells) => Object.fromEntries(header!.map((h, i) => [h.toLowerCase().replace(/[^a-z]+/g, '_').replace(/^_|_$/g, ''), cells[i] ?? ''])));
}

const repoLink = (path: string) => `${REPO_URL}/${path}`;

/** Points SPEC.md's repository-relative links at the right place on the site or on GitHub. */
function rewriteLinks(markdown: string): string {
  return markdown.replace(/\]\((?!https?:|#)([^)]+)\)/g, (_m, target: string) => {
    if (target.startsWith('schema/')) return `](/reference/fields/)`;
    if (target === 'SPEC.md') return '](/reference/specification/)';
    if (target === 'CREW_SPEC.md') return '](/reference/crew-specification/)';
    if (target === 'WORKFLOW_SPEC.md') return '](/reference/workflow-specification/)';
    if (target === 'EVALS_SPEC.md') return '](/reference/evals-specification/)';
    return `](${repoLink(target)})`;
  });
}

function specificationPage(): string {
  const body = spec
    .replace(/^# .*\n+/, '')
    .replace(/^Status: .*\n+/m, '');
  return `---
title: Specification
description: The full normative text of agent/v1, copied from SPEC.md at build time.
tableOfContents:
  maxHeadingLevel: 3
---

:::note[Generated page]
This is [SPEC.md](${repoLink('SPEC.md')}), copied verbatim when the site is built. The other docs pages explain it; where they differ, this text wins.
:::

${rewriteLinks(body)}`;
}

function crewSpecificationPage(): string {
  const body = crewSpec
    .replace(/^# .*\n+/, '')
    .replace(/^Status: .*\n+/m, '');
  return `---
title: Crew specification
description: The full normative text of crew/v1, copied from CREW_SPEC.md at build time.
tableOfContents:
  maxHeadingLevel: 3
---

:::note[Generated page]
This is [CREW_SPEC.md](${repoLink('CREW_SPEC.md')}), copied verbatim when the site is built. The [Crews](/crews/overview/) pages explain it; where they differ, this text wins.
:::

${rewriteLinks(body)}`;
}

function workflowSpecificationPage(): string {
  const body = workflowSpec
    .replace(/^# .*\n+/, '')
    .replace(/^Status: .*\n+/m, '');
  return `---
title: Workflow specification
description: The full normative text of crew/v2, copied from WORKFLOW_SPEC.md at build time.
tableOfContents:
  maxHeadingLevel: 3
---

:::note[Generated page]
This is [WORKFLOW_SPEC.md](${repoLink('WORKFLOW_SPEC.md')}), copied verbatim when the site is built. The [Workflows](/workflows/overview/) pages explain it; where they differ, this text wins.
:::

${rewriteLinks(body)}`;
}

function evalsSpecificationPage(): string {
  const body = evalsSpec
    .replace(/^# .*\n+/, '')
    .replace(/^Status: .*\n+/m, '');
  return `---
title: Evals specification
description: The full normative text of evals/v1, copied from EVALS_SPEC.md at build time.
tableOfContents:
  maxHeadingLevel: 3
---

:::note[Generated page]
This is [EVALS_SPEC.md](${repoLink('EVALS_SPEC.md')}), copied verbatim when the site is built. The [Evals](/evals/overview/) page explains it; where they differ, this text wins.
:::

${rewriteLinks(body)}`;
}

// ---------------------------------------------------------------- JSON Schema field reference

interface Field {
  name: string;
  type: string;
  required: boolean;
  description: string;
}

const esc = (text: string) => text.replace(/\|/g, '\\|').replace(/\n/g, ' ');
const code = (text: string) => `\`${text.replace(/`/g, "'")}\``;

/** A short human description of a schema's type, linking `$ref`s to their sections. */
function typeOf(schema: unknown, defs: Json): string {
  if (schema === true) return 'any';
  if (!isObject(schema)) return 'any';
  if (typeof schema.$ref === 'string') {
    if (schema.$ref.startsWith('https://json-schema.org/')) return 'a JSON Schema';
    const name = schema.$ref.replace('#/$defs/', '');
    return `[${name}](#${anchor(name)})`;
  }
  if ('const' in schema) return code(JSON.stringify(schema.const));
  if (Array.isArray(schema.enum)) return schema.enum.map((v) => code(String(v))).join(' | ');
  if (Array.isArray(schema.anyOf)) {
    if (schema.anyOf.every((s) => isObject(s) && typeof s.pattern === 'string' && !s.type)) return `string matching one of the patterns below`;
    return schema.anyOf.map((s) => typeOf(s, defs)).join(' or ');
  }
  const constraints: string[] = [];
  if (typeof schema.pattern === 'string') constraints.push(`matching ${code(schema.pattern)}`);
  if (typeof schema.minLength === 'number' && schema.minLength > 0) constraints.push('non-empty');
  if (typeof schema.minimum === 'number') constraints.push(`≥ ${schema.minimum}`);
  if (schema.uniqueItems === true) constraints.push('unique items');
  if (typeof schema.minItems === 'number') constraints.push(`at least ${schema.minItems}`);
  if (typeof schema.minProperties === 'number') constraints.push(`at least ${schema.minProperties} key`);
  switch (schema.type) {
    case 'array':
      return [`list of ${typeOf(schema.items, defs)}`, ...constraints].join(', ');
    case 'object':
      if (isObject(schema.additionalProperties) || schema.additionalProperties === true) {
        const key = isObject(schema.propertyNames) ? ` (keys: ${typeOf(schema.propertyNames, defs)})` : '';
        return `map of ${typeOf(schema.additionalProperties, defs)}${key}`;
      }
      return ['mapping', ...constraints].join(', ');
    case undefined:
      return constraints.length > 0 ? `string ${constraints.join(', ')}` : 'any';
    default:
      return [String(schema.type), ...constraints].join(', ');
  }
}

const anchor = (name: string) => name.toLowerCase();

function fieldsOf(schema: Json, defs: Json): Field[] {
  const properties = isObject(schema.properties) ? schema.properties : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  return Object.entries(properties)
    .filter(([, value]) => value !== true)
    .map(([name, value]) => ({
      name,
      type: typeOf(value, defs),
      required: required.has(name),
      description: isObject(value) && typeof value.description === 'string' ? value.description : '',
    }));
}

function fieldTable(fields: Field[]): string {
  const rows = fields.map((f) => `| ${code(f.name)} | ${esc(f.type)} | ${f.required ? 'yes' : ''} | ${esc(f.description)} |`);
  return ['| Key | Type | Required | Description |', '| --- | --- | --- | --- |', ...rows].join('\n');
}

/** Object-shaped variants of a conditional schema (if/then/else, allOf of if/then). */
function variants(schema: Json): { label: string; schema: Json }[] {
  const out: { label: string; schema: Json }[] = [];
  const visit = (s: unknown, label: string) => {
    if (!isObject(s)) return;
    if (isObject(s.if)) {
      const cond = s.if;
      const req = Array.isArray(cond.required) ? cond.required.join(', ') : '';
      const constProp = isObject(cond.properties)
        ? Object.entries(cond.properties).map(([k, v]) => (isObject(v) && 'const' in v ? `${k}: ${String(v.const)}` : '')).filter(Boolean)[0]
        : undefined;
      visit(s.then, constProp ?? `with ${req}`);
      visit(s.else, 'otherwise');
      return;
    }
    if (Array.isArray(s.allOf)) {
      for (const sub of s.allOf) visit(sub, label);
      if (isObject(s.properties) && Object.keys(s.properties).length > 0 && !s.allOf.some((x) => isObject(x) && x.if)) out.push({ label, schema: s });
      return;
    }
    if (typeof s.$ref === 'string') {
      out.push({ label, schema: s });
      return;
    }
    if (isObject(s.properties) && Object.values(s.properties).some((v) => v !== true)) {
      const required = Array.isArray(s.required) ? s.required.map(String) : [];
      out.push({ label: label === 'otherwise' && required.length > 0 ? `with ${required.join(', ')}` : label, schema: s });
    }
  };
  visit(schema, '');
  return out;
}

function renderDef(name: string, def: Json, defs: Json): string {
  const lines = [`### ${name}`, ''];
  if (typeof def.description === 'string') lines.push(def.description, '');
  const vs = variants(def);
  if (isObject(def.properties) && !def.if && !def.allOf) {
    lines.push(fieldTable(fieldsOf(def, defs)), '');
    if (def.additionalProperties === false) lines.push('No other keys are allowed.', '');
    else if (isObject(def.additionalProperties)) {
      const keys = isObject(def.propertyNames) ? ` named ${typeOf(def.propertyNames, defs)}` : '';
      lines.push(`Other keys${keys}: ${typeOf(def.additionalProperties, defs)}. The reference validator accepts only events added by a declared extension.`, '');
    }
  } else if (vs.length > 0) {
    for (const v of vs) {
      const label = v.label.startsWith('with ') ? `With \`${v.label.slice(5)}\`` : v.label;
      if (typeof v.schema.$ref === 'string') {
        lines.push(`**${label.charAt(0).toUpperCase()}${label.slice(1)}**: a ${typeOf(v.schema, defs)}.`, '');
        continue;
      }
      if (label) lines.push(`**${label}**`, '');
      lines.push(fieldTable(fieldsOf(v.schema, defs)), '');
    }
    lines.push('No other keys are allowed in any form.', '');
  } else if (Array.isArray(def.oneOf) && def.oneOf.every((s) => isObject(s) && Array.isArray(s.required) && s.required.length === 1 && isObject(s.properties))) {
    // Exactly one of several single-key forms (an eval expectation).
    lines.push('Exactly one of these forms:', '', '| Key | Type | Description |', '| --- | --- | --- |');
    for (const form of def.oneOf as Json[]) {
      const key = String((form.required as unknown[])[0]);
      lines.push(`| ${code(key)} | ${esc(typeOf((form.properties as Json)[key], defs))} | ${esc(typeof form.description === 'string' ? form.description : '')} |`);
    }
    lines.push('');
  } else if (Array.isArray(def.anyOf) && def.anyOf.every((s) => isObject(s) && (typeof s.pattern === 'string' || typeof s.$ref === 'string'))) {
    lines.push('A string matching one of:', '');
    for (const s of def.anyOf as Json[]) lines.push(`- ${typeof s.pattern === 'string' ? code(s.pattern) : typeOf(s, defs)}`);
    lines.push('');
  } else {
    lines.push(`Type: ${typeOf(def, defs)}.`, '');
  }
  return lines.join('\n');
}

function schemaSection(title: string, file: string, intro: string): string {
  const schema = readJson(file);
  const defs = isObject(schema.$defs) ? schema.$defs : {};
  const out = [`## ${title}`, '', intro, '', `Source: [\`${file}\`](${repoLink(file)}) (\`${String(schema.$id)}\`).`, ''];
  if (typeof schema.description === 'string') out.push(`> ${schema.description}`, '');
  out.push(fieldTable(fieldsOf(schema, defs)), '');
  if (isObject(schema.patternProperties)) {
    for (const [pattern, value] of Object.entries(schema.patternProperties)) {
      out.push(`Keys matching ${code(pattern)}: ${isObject(value) && typeof value.description === 'string' ? value.description : 'allowed'}`, '');
    }
  }
  if (schema.additionalProperties === false) out.push('Any other top-level key is an error.', '');
  for (const [name, def] of Object.entries(defs)) {
    if (isObject(def)) out.push(renderDef(name, def, defs));
  }
  // Nested object properties that are not $defs (extension blocks and events).
  if (!isObject(schema.$defs) && isObject(schema.properties)) {
    for (const [name, value] of Object.entries(schema.properties)) {
      if (!isObject(value)) continue;
      const inner = isObject(value.additionalProperties) ? value.additionalProperties : isObject(value.items) ? value.items : undefined;
      if (inner && isObject(inner.properties)) {
        out.push(`### ${name} entries`, '', fieldTable(fieldsOf(inner, defs)), '');
      }
    }
  }
  return out.join('\n');
}

function fieldsPage(): string {
  return `---
title: Field reference
description: Every key agent/v1, crew/v1 and evals/v1 accept, generated from the JSON Schemas at build time.
tableOfContents:
  maxHeadingLevel: 3
---

:::note[Generated page]
This page is generated from the JSON Schemas in [\`schema/\`](${repoLink('schema')}) every time the site builds, so it always matches what the validator accepts. Rules that JSON Schema cannot express (extension ownership, handler names, \`file:\` containment and secrets) are in the [specification](/reference/specification/).
:::

${schemaSection('agent/v1', 'schema/agent.schema.json', 'The agent file itself (`config.yaml`).')}
${schemaSection('extension/v1', 'schema/extension.schema.json', 'An extension manifest (`extension.yaml`). See [Extensions](/spec/extensions/).')}
${schemaSection('handlers/v1', 'schema/handlers.schema.json', 'A runtime’s handler catalogue, passed to the validator with `--handlers`. See [Validation](/spec/validation/).')}
${schemaSection('crew/v1', 'schema/crew.schema.json', 'A crew file (`crew.yaml`). See [Crews](/crews/overview/).')}
${schemaSection('pattern/v1', 'schema/pattern.schema.json', 'An interaction pattern manifest (`pattern.yaml`). See [Patterns](/crews/patterns/).')}
${schemaSection('evals/v1', 'schema/evals.schema.json', 'An eval suite, named from an agent or crew file’s `evals`. See [Evals](/evals/overview/).')}
${schemaSection('eval-report/v1', 'schema/eval-report.schema.json', 'The JSON report `crewcompose eval --report` writes. See [Evals](/evals/overview/#the-report).')}
`;
}

// ---------------------------------------------------------------- run

const agentSchema = readJson('schema/agent.schema.json');
const hookEvents = Object.keys((agentSchema.$defs as Json & { hooks: { properties: Json } }).hooks.properties);
const events = rowsToObjects(tableUnderHeading(spec, '### 7.1 Events'));
const eventNames = events.map((e) => e.event?.replace(/`/g, ''));
if (eventNames.join() !== hookEvents.join()) fail(`SPEC.md §7.1 events (${eventNames.join()}) differ from the schema (${hookEvents.join()})`);

const crewSchema = readJson('schema/crew.schema.json');
const crewHookEvents = Object.keys((crewSchema.$defs as Json & { hooks: { properties: Json } }).hooks.properties);
const crewEvents = rowsToObjects(tableUnderHeading(crewSpec, '## 11. Hooks and guards'));
if (crewEvents.map((e) => e.event?.replace(/`/g, '')).join() !== crewHookEvents.join()) {
  fail(`CREW_SPEC.md §11 events differ from the crew schema (${crewHookEvents.join()})`);
}

const data = {
  adapters: capabilities(),
  crewEvents,
  crewCodes: rowsToObjects(tableUnderHeading(crewSpec, '## 15. Validation')),
  crewCapabilities: rowsToObjects(tableUnderHeading(crewSpec, '## 12. Capabilities')),
  remoteProtocols: rowsToObjects(tableUnderHeading(crewSpec, '## 5. Remote agents')),
  events,
  diagnostics: rowsToObjects(tableUnderHeading(spec, '### 12.1 What a validator checks')),
  topLevel: rowsToObjects(tableUnderHeading(spec, '## 3. Top level')),
  referenceKinds: rowsToObjects(tableUnderHeading(spec, '### 9.2 Kinds and where they may appear')),
  versions: rowsToObjects(tableUnderHeading(spec, '### 9.3 Versions')),
  model: rowsToObjects(tableUnderHeading(spec, '## 5. Model')),
  match: rowsToObjects(tableUnderHeading(spec, '### 7.3 Match')),
  mcpForms: rowsToObjects(tableUnderHeading(spec, '### 6.4 MCP')),
  metadata: rowsToObjects(tableUnderHeading(spec, '### 3.1 Catalogue metadata')),
  evalFixtures: rowsToObjects(tableUnderHeading(evalsSpec, '## 3. Fixtures')),
  evalExpectations: rowsToObjects(tableUnderHeading(evalsSpec, '## 6. Expectations')),
  evalResults: rowsToObjects(tableUnderHeading(evalsSpec, '### 6.1 The result object')),
};

write('src/generated/data.json', `${JSON.stringify(data, null, 2)}\n`);
write('src/content/docs/reference/fields.md', fieldsPage());
write('src/content/docs/reference/specification.md', specificationPage());
write('src/content/docs/reference/crew-specification.md', crewSpecificationPage());
write('src/content/docs/reference/workflow-specification.md', workflowSpecificationPage());
write('src/content/docs/reference/evals-specification.md', evalsSpecificationPage());
