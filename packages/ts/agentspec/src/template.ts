/**
 * Templating shared by agent/v1 (`{{params.name}}`, `when:`) and crew/v2 (§9): `{{dotted.path}}`
 * interpolation over a scope of values, and the small structured conditions `when:` and
 * `until:` use. Deliberately not a language: a template only reads values, and a condition
 * only compares them.
 */

/** A template read a path that holds nothing and was not marked optional with `?`. */
export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateError';
  }
}

/** A `when:` written as a string that is not one of the comparisons the shorthand allows. */
export class ConditionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConditionError';
  }
}

export type Scope = Record<string, unknown>;

/** A condition in its structured form: `{ path, equals }`, `{ path, in }`, `{ all: [...] }`, ... */
export type Condition = Record<string, unknown>;

/** `{{ path }}` (or `{{ path? }}`, optional) inside a template string. */
export const INTERPOLATION = /\{\{\s*([^{}]*?)\s*\}\}/g;
/** What a `{{ }}` may hold: a dotted path, optionally ending in `?`. */
export const TEMPLATE_PATH = /^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*\??$/;
const WHOLE = /^\{\{\s*([^{}]*?)\s*\}\}$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The first segment of a template expression or condition path (`params` for `params.tier?`). */
export function rootOf(expression: string): string {
  return expression.split('.')[0]!.replace(/\?$/, '');
}

/** The value at a dotted path (`a.b.0.c`), or `undefined`. Array elements are numbered from 0. */
export function lookup(scope: unknown, path: string): unknown {
  let value: unknown = scope;
  for (const segment of path.split('.')) {
    if (Array.isArray(value) && /^(0|[1-9][0-9]*)$/.test(segment)) value = value[Number(segment)];
    else if (isObject(value) && Object.hasOwn(value, segment)) value = value[segment];
    else return undefined;
  }
  return value;
}

function read(scope: Scope, expression: string): unknown {
  const optional = expression.endsWith('?');
  const path = optional ? expression.slice(0, -1) : expression;
  const value = lookup(scope, path);
  if (value === undefined && !optional) throw new TemplateError(`{{${expression}}} is not set (mark it {{${path}?}} if it may be missing)`);
  return value;
}

/** How a value reads inside a longer string: text as is, nothing as empty, anything else as JSON. */
export function stringify(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

/**
 * Render one template string. A string that is exactly one `{{path}}` keeps the value's own
 * type (an object stays an object); anything else is text with each `{{path}}` filled in.
 * With `roots`, only holes whose path starts with one of them are filled; any other `{{ }}`
 * is left as written (agent/v1 fills `{{params...}}` only, so other braces stay plain text).
 */
export function renderString(text: string, scope: Scope, roots?: ReadonlySet<string>): unknown {
  const fills = (expression: string) => roots === undefined || roots.has(rootOf(expression));
  const whole = WHOLE.exec(text);
  if (whole && fills(whole[1]!)) return read(scope, whole[1]!);
  return text.replaceAll(INTERPOLATION, (hole, expression: string) => (fills(expression) ? stringify(read(scope, expression)) : hole));
}

/** Render every string in a value (objects and arrays deeply), leaving other values as they are. */
export function render(value: unknown, scope: Scope, roots?: ReadonlySet<string>): unknown {
  if (typeof value === 'string') return renderString(value, scope, roots);
  if (Array.isArray(value)) return value.map((item) => render(item, scope, roots));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, render(v, scope, roots)]));
  return value;
}

/** Render a template that must produce text (an argument, a path, a prompt). */
export function renderText(text: string, scope: Scope, roots?: ReadonlySet<string>): string {
  return stringify(renderString(text, scope, roots));
}

/** The `{{ }}` expressions in a string, as written (trimmed). */
export function holes(text: string): string[] {
  return [...text.matchAll(INTERPOLATION)].map((match) => match[1] ?? '');
}

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => same(item, b[i]));
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && same(a[key], b[key]));
  }
  return false;
}

/** Whether a structured condition holds over a scope. Paths that hold nothing compare as missing. */
export function test(condition: Condition, scope: unknown): boolean {
  if (Array.isArray(condition.all)) return condition.all.every((c) => test(c as Condition, scope));
  if (Array.isArray(condition.any)) return condition.any.some((c) => test(c as Condition, scope));
  if (isObject(condition.not)) return !test(condition.not, scope);
  if (typeof condition.every === 'string' || typeof condition.some === 'string') {
    const list = lookup(scope, String(condition.every ?? condition.some));
    if (!Array.isArray(list)) return false;
    const where = condition.where as Condition;
    return typeof condition.every === 'string' ? list.length > 0 && list.every((item) => test(where, item)) : list.some((item) => test(where, item));
  }
  const value = lookup(scope, String(condition.path));
  if ('exists' in condition) return (value !== undefined && value !== null) === condition.exists;
  if ('equals' in condition) return same(value, condition.equals);
  if (Array.isArray(condition.in)) return condition.in.some((option) => same(value, option));
  if (Array.isArray(condition.not_in)) return !condition.not_in.some((option) => same(value, option));
  return false;
}

const SHORTHAND = /^\s*([A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*)(?:\s*(==|!=)|\s+(not\s+in|in)(?=[\s[]))\s*([\s\S]*?)\s*$/;
const NUMBER = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/;

/** Read one literal (a quoted string, number, true, false or null) or a `[...]` list of them. */
function literal(text: string, at: number, list: boolean): { value: unknown; end: number } {
  const rest = text.slice(at);
  if (list && rest.startsWith('[')) {
    const items: unknown[] = [];
    let i = at + 1;
    const skip = () => {
      while (/\s/.test(text[i] ?? '')) i++;
    };
    skip();
    if (text[i] === ']') return { value: items, end: i + 1 };
    for (;;) {
      skip();
      const item = literal(text, i, false);
      items.push(item.value);
      i = item.end;
      skip();
      if (text[i] === ',') i++;
      else if (text[i] === ']') return { value: items, end: i + 1 };
      else throw new ConditionError(`expected , or ] at "${text.slice(i)}"`);
    }
  }
  if (rest.startsWith("'")) {
    const close = rest.indexOf("'", 1);
    if (close < 0) throw new ConditionError('unterminated string');
    return { value: rest.slice(1, close), end: at + close + 1 };
  }
  if (rest.startsWith('"')) {
    const match = /^"(?:[^"\\]|\\.)*"/.exec(rest);
    if (!match) throw new ConditionError('unterminated string');
    return { value: JSON.parse(match[0]) as string, end: at + match[0].length };
  }
  const word = /^(true|false|null)\b/.exec(rest);
  if (word) return { value: word[1] === 'null' ? null : word[1] === 'true', end: at + word[0].length };
  const number = NUMBER.exec(rest);
  if (number) return { value: Number(number[0]), end: at + number[0].length };
  throw new ConditionError(`expected a quoted string, a number, true, false or null at "${rest}"`);
}

/**
 * Parse the string shorthand for one comparison into its structured form:
 * `path == value`, `path != value`, `path in [values]` or `path not in [values]`, where a value
 * is a quoted string, a number, `true`, `false` or `null`. There is nothing else: combine
 * comparisons with the structured `all:`, `any:` and `not:`.
 */
export function parseCondition(source: string): Condition {
  const match = SHORTHAND.exec(source);
  if (!match) throw new ConditionError(`"${source}" is not a comparison; write <path> == <value>, <path> != <value>, <path> in [<values>] or <path> not in [<values>]`);
  const path = match[1]!;
  const op = (match[2] ?? match[3]!).replace(/\s+/g, ' ');
  const rawValue = match[4]!;
  let parsed;
  try {
    parsed = literal(rawValue, 0, true);
  } catch (error) {
    throw new ConditionError(`"${source}": ${(error as Error).message}`);
  }
  if (parsed.end !== rawValue.length) throw new ConditionError(`"${source}": unexpected "${rawValue.slice(parsed.end)}" after the value`);
  const value = parsed.value;
  if ((op === 'in' || op === 'not in') && (!Array.isArray(value) || value.length === 0)) {
    throw new ConditionError(`"${source}": ${op} needs a non-empty [list]`);
  }
  if (op === '==') return { path, equals: value };
  if (op === '!=') return { not: { path, equals: value } };
  return op === 'in' ? { path, in: value } : { path, not_in: value };
}

/** A condition as written (a string shorthand, or a structured form whose parts may be strings) in its structured form. */
export function normaliseCondition(value: unknown): Condition {
  if (typeof value === 'string') return parseCondition(value);
  if (!isObject(value)) throw new ConditionError('a condition is a string or a mapping');
  const out: Condition = { ...value };
  for (const key of ['all', 'any'] as const) {
    if (Array.isArray(value[key])) out[key] = value[key].map(normaliseCondition);
  }
  if ('not' in value) out.not = normaliseCondition(value.not);
  return out;
}

/** Every path a structured condition reads, outside `where:` (whose paths are relative to a list element). */
export function conditionPaths(condition: Condition): string[] {
  const out: string[] = [];
  for (const key of ['path', 'every', 'some'] as const) if (typeof condition[key] === 'string') out.push(condition[key]);
  for (const key of ['all', 'any'] as const) {
    const list = condition[key];
    if (Array.isArray(list)) for (const c of list) if (isObject(c)) out.push(...conditionPaths(c));
  }
  if (isObject(condition.not)) out.push(...conditionPaths(condition.not));
  return out;
}
