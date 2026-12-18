import type { DiagnosticCode } from './diagnostics.ts';
import { isObject, pointer, suggest } from './locations.ts';
import { ConditionError, conditionPaths, holes, normaliseCondition, rootOf, TEMPLATE_PATH } from './template.ts';

/** The only root an agent/v1 template or `when:` reads (SPEC.md §5.2): the session's params. */
export const AGENT_TEMPLATE_ROOTS: ReadonlySet<string> = new Set(['params']);

type Add = (code: DiagnosticCode, ptr: string, message: string) => void;
type Path = (string | number)[];

const hint = (name: string, declared: readonly string[]) => {
  const close = suggest(name, declared);
  return close ? ` (did you mean "${close}"?)` : declared.length > 0 ? ` (declared: ${declared.join(', ')})` : '; the agent declares no params';
};

/** Whether a string holds a `{{params...}}` hole. */
function hasParamHole(text: string): boolean {
  return holes(text).some((expression) => rootOf(expression) === 'params');
}

/** Whether a value holds a `{{params...}}` template anywhere (objects and arrays deeply). */
export function hasParamTemplate(value: unknown): boolean {
  if (typeof value === 'string') return hasParamHole(value);
  if (Array.isArray(value)) return value.some(hasParamTemplate);
  if (isObject(value)) return Object.values(value).some(hasParamTemplate);
  return false;
}

/**
 * Check the `{{params...}}` holes in a string: each is a dotted path whose second segment is a
 * declared param. Any other `{{ }}` is plain text in agent/v1 and is not checked.
 */
export function checkParamTemplates(text: string, declared: readonly string[], ptr: string, add: Add): void {
  for (const expression of holes(text)) {
    if (rootOf(expression) !== 'params') continue;
    if (!TEMPLATE_PATH.test(expression)) {
      add('interpolation', ptr, `"{{${expression}}}" is not a dotted path; templates only read values, as {{params.name}}`);
      continue;
    }
    const name = expression.split('.')[1]?.replace(/\?$/, '');
    if (name !== undefined && !declared.includes(name)) add('unknown-param', ptr, `"{{${expression}}}" reads param "${name}", which the agent does not declare${hint(name, declared)}`);
  }
}

function checkStrings(value: unknown, path: Path, declared: readonly string[], add: Add): void {
  if (typeof value === 'string') checkParamTemplates(value, declared, pointer(path), add);
  else if (Array.isArray(value)) value.forEach((item, i) => checkStrings(item, [...path, i], declared, add));
  else if (isObject(value)) for (const [key, item] of Object.entries(value)) checkStrings(item, [...path, key], declared, add);
}

/** Check a `when:` condition: well formed, and reading only declared params. */
function checkCondition(value: unknown, path: Path, declared: readonly string[], add: Add): void {
  if (value === undefined || value === null) return;
  let condition;
  try {
    condition = normaliseCondition(value);
  } catch (error) {
    if (!(error instanceof ConditionError)) throw error;
    add('condition', pointer(path), error.message);
    return;
  }
  for (const read of conditionPaths(condition)) {
    const [root, name] = read.split('.');
    if (root !== 'params' || name === undefined) {
      add('unknown-param', pointer(path), `"${read}" is not a param; when: reads the session's params only, as params.<name>`);
    } else if (!declared.includes(name)) {
      add('unknown-param', pointer(path), `"${read}" reads param "${name}", which the agent does not declare${hint(name, declared)}`);
    }
  }
}

/**
 * The agent/v1 templating rules (SPEC.md §5.2, §5.3): `{{params...}}` in the prompt, tool
 * descriptions, MCP headers and handler `with:` values names declared params; every `when:`
 * is a well-formed condition over declared params; and a guard with `when:` is marked
 * `optional: true`, so a guard is never dropped by accident.
 */
export function checkAgentTemplates(doc: Record<string, unknown>, add: Add): void {
  const declared = isObject(doc.params) ? Object.keys(doc.params) : [];
  if (typeof doc.prompt === 'string') checkParamTemplates(doc.prompt, declared, '/prompt', add);
  if (isObject(doc.tools)) {
    for (const [name, tool] of Object.entries(doc.tools)) {
      if (!isObject(tool)) continue;
      if (typeof tool.description === 'string') checkParamTemplates(tool.description, declared, pointer(['tools', name, 'description']), add);
      checkCondition(tool.when, ['tools', name, 'when'], declared, add);
    }
  }
  if (isObject(doc.mcp)) {
    for (const [name, server] of Object.entries(doc.mcp)) {
      if (!isObject(server)) continue;
      checkStrings(server.headers, ['mcp', name, 'headers'], declared, add);
      checkCondition(server.when, ['mcp', name, 'when'], declared, add);
    }
  }
  if (Array.isArray(doc.skills)) {
    doc.skills.forEach((skill, i) => {
      if (isObject(skill)) checkCondition(skill.when, ['skills', i, 'when'], declared, add);
    });
  }
  for (const section of ['hooks', 'guards'] as const) {
    const byEvent = doc[section];
    if (!isObject(byEvent)) continue;
    for (const [event, entries] of Object.entries(byEvent)) {
      if (!Array.isArray(entries)) continue;
      entries.forEach((entry, i) => {
        if (!isObject(entry)) return;
        const at = [section, event, i];
        checkStrings(entry.with, [...at, 'with'], declared, add);
        if (section === 'hooks') return;
        checkCondition(entry.when, [...at, 'when'], declared, add);
        if (entry.when !== undefined && entry.optional !== true) {
          add('required-guard', pointer([...at, 'when']), 'a guard with when: must be marked optional: true; without it, a guard is always part of the session');
        }
      });
    }
  }
}
