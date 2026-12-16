/**
 * crew/v2 templating: `{{dotted.path}}` interpolation over a scope of values, and the
 * small structured conditions `when:` and `until:` use. Deliberately not a language: a
 * template only reads values, and a condition only compares them.
 */

/** A template read a path that holds nothing and was not marked optional with `?`. */
export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateError';
  }
}

export type Scope = Record<string, unknown>;

/** A `when:` / `until.when:` condition, as written in the crew file. */
export type Condition = Record<string, unknown>;

const INTERPOLATION = /\{\{\s*([^{}]*?)\s*\}\}/g;
const WHOLE = /^\{\{\s*([^{}]*?)\s*\}\}$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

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
 */
export function renderString(text: string, scope: Scope): unknown {
  const whole = WHOLE.exec(text);
  if (whole) return read(scope, whole[1]!);
  return text.replaceAll(INTERPOLATION, (_, expression: string) => stringify(read(scope, expression)));
}

/** Render every string in a value (objects and arrays deeply), leaving other values as they are. */
export function render(value: unknown, scope: Scope): unknown {
  if (typeof value === 'string') return renderString(value, scope);
  if (Array.isArray(value)) return value.map((item) => render(item, scope));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, render(v, scope)]));
  return value;
}

/** Render a template that must produce text (an argument, a path, a prompt). */
export function renderText(text: string, scope: Scope): string {
  return stringify(renderString(text, scope));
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

/** Whether a condition holds over a scope. Paths that hold nothing compare as missing. */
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
