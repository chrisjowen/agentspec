import type { Diagnostic, DiagnosticCode } from './diagnostics.ts';
import { isObject, pointer } from './locations.ts';
import { resolvePinned, type Lock } from './lock.ts';
import { parseReference } from './reference.ts';
import { ResolveError } from './resolver.ts';
import { compileForeignSchema, schemaIssues } from './schemas.ts';

/** The largest icon a `file:` reference may name (agent/v1 §3.1.1). */
export const MAX_ICON_BYTES = 256 * 1024;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const IDSTRING = /^[A-Za-z0-9.-]+$/;
const LICENSE_REF = /^(?:DocumentRef-[A-Za-z0-9.-]+:)?LicenseRef-[A-Za-z0-9.-]+$/;

/**
 * Whether `text` is an SPDX license expression (SPDX 2.3 Annex D): license ids (optionally
 * `+`), `LicenseRef-…`, combined with `AND`, `OR` and `WITH <exception>`, in parentheses.
 * Syntax only: ids are not checked against the SPDX list.
 */
export function isSpdxExpression(text: string): boolean {
  const tokens = text.match(/\(|\)|[^\s()]+/g) ?? [];
  if (tokens.length === 0) return false;
  let at = 0;
  const peek = () => tokens[at];
  const license = (token: string | undefined) => token !== undefined && (LICENSE_REF.test(token) || IDSTRING.test(token.endsWith('+') ? token.slice(0, -1) : token)) && !['AND', 'OR', 'WITH'].includes(token);
  const primary = (): boolean => {
    if (peek() === '(') {
      at++;
      if (!or() || peek() !== ')') return false;
      at++;
      return true;
    }
    if (!license(peek())) return false;
    at++;
    if (peek() === 'WITH') {
      at++;
      const exception = peek();
      if (exception === undefined || !IDSTRING.test(exception) || ['AND', 'OR', 'WITH'].includes(exception)) return false;
      at++;
    }
    return true;
  };
  const and = (): boolean => {
    if (!primary()) return false;
    while (peek() === 'AND') {
      at++;
      if (!primary()) return false;
    }
    return true;
  };
  const or = (): boolean => {
    if (!and()) return false;
    while (peek() === 'OR') {
      at++;
      if (!and()) return false;
    }
    return true;
  };
  return or() && at === tokens.length;
}

/** Why an SVG is not safe to render (agent/v1 §3.1.1), or undefined when it is. */
export function unsafeSvg(text: string): string | undefined {
  if (!/<svg[\s>]/i.test(text)) return 'is not an SVG document';
  if (/<script[\s>/]/i.test(text)) return 'contains a <script>';
  if (/<foreignObject[\s>/]/i.test(text)) return 'contains a <foreignObject>';
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) return 'declares a DOCTYPE or ENTITY';
  if (/[\s"'/]on[a-z]+\s*=/i.test(text)) return 'has an event handler attribute (on…=)';
  if (/javascript:/i.test(text)) return 'contains a javascript: URL';
  if (/@import/i.test(text)) return 'contains an @import';
  for (const match of text.matchAll(/(?:xlink:)?href\s*=\s*(["'])(.*?)\1/gi)) {
    if (!match[2]!.trim().startsWith('#')) return `references something outside the document (${match[0]})`;
  }
  for (const match of text.matchAll(/url\(\s*(["']?)(.*?)\1\s*\)/gi)) {
    if (!match[2]!.trim().startsWith('#')) return `references something outside the document (${match[0]})`;
  }
  return undefined;
}

/** Why the bytes of a `file:` icon at `path` are not an acceptable icon, or undefined. */
export function iconProblem(path: string, data: Uint8Array): string | undefined {
  if (data.length > MAX_ICON_BYTES) return `is ${data.length} bytes; an icon may be at most ${MAX_ICON_BYTES}`;
  const lower = path.toLowerCase();
  if (lower.endsWith('.png')) {
    return PNG_SIGNATURE.every((byte, i) => data[i] === byte) ? undefined : 'is named .png but is not a PNG image';
  }
  if (lower.endsWith('.svg')) {
    const problem = unsafeSvg(new TextDecoder().decode(data));
    return problem ? `is not a safe SVG: it ${problem}` : undefined;
  }
  return 'must be a .png or .svg file';
}

export interface MetadataOptions {
  baseDir?: string | undefined;
  lock?: Lock | undefined;
}

/**
 * Check a file's catalogue `metadata` beyond its JSON Schema (agent/v1 §3.1): the SPDX
 * expression, a `file:` icon's type, size and safety, localised strings and starter prompts'
 * `params` against the file's `params` schemas (a crew/v1 file has none).
 */
export async function metadataDiagnostics(doc: Record<string, unknown>, options: MetadataOptions = {}): Promise<Diagnostic[]> {
  const diagnostics: Diagnostic[] = [];
  const add = (code: DiagnosticCode, ptr: string, message: string) => diagnostics.push({ code, pointer: ptr, message });
  const metadata = doc.metadata;
  if (!isObject(metadata)) return diagnostics;

  if (typeof metadata.license === 'string' && !isSpdxExpression(metadata.license)) {
    add('metadata-license', '/metadata/license', `"${metadata.license}" is not an SPDX license expression (for example MIT, Apache-2.0 OR MIT, LicenseRef-Acme)`);
  }

  if (typeof metadata.icon === 'string' && metadata.icon.startsWith('file:') && options.baseDir !== undefined) {
    const parsed = parseReference(metadata.icon, { fileOnly: true });
    if (parsed.ok) {
      try {
        const resolved = await resolvePinned(parsed.ref, { baseDir: options.baseDir }, options.lock);
        const problem =
          resolved.content.type === 'file' ? iconProblem(parsed.ref.scheme === 'file' ? parsed.ref.path : metadata.icon, resolved.content.data) : 'must be a file, not a directory';
        if (problem) add('metadata-icon', '/metadata/icon', `${metadata.icon} ${problem}`);
      } catch (error) {
        // Containment, existence and the lock are reported with the file's other references.
        if (!(error instanceof ResolveError)) throw error;
      }
    }
  }

  const locale = typeof metadata.default_locale === 'string' ? metadata.default_locale : 'en';
  const localised = (value: unknown, ptr: string) => {
    if (isObject(value) && !Object.hasOwn(value, locale)) add('metadata-locale', ptr, `a localised string must include the default locale "${locale}"`);
  };
  localised(metadata.title, '/metadata/title');

  const params = isObject(doc.params) ? doc.params : {};
  const ids = new Set<string>();
  if (Array.isArray(metadata.starter_prompts)) {
    metadata.starter_prompts.forEach((starter, i) => {
      if (!isObject(starter)) return;
      const at = pointer(['metadata', 'starter_prompts', i]);
      localised(starter.label, `${at}/label`);
      localised(starter.prompt, `${at}/prompt`);
      if (typeof starter.id === 'string') {
        if (ids.has(starter.id)) add('schema', `${at}/id`, `starter prompt id "${starter.id}" is used twice`);
        ids.add(starter.id);
      }
      if (!isObject(starter.params)) return;
      for (const [name, value] of Object.entries(starter.params)) {
        const where = `${at}/params${pointer([name])}`;
        const schema = Object.hasOwn(params, name) ? params[name] : undefined;
        if (schema === undefined) {
          add('metadata-params', where, doc.spec === 'crew/v1' ? 'a crew/v1 file has no params, so its starter prompts take none' : `unknown param "${name}"`);
          continue;
        }
        let validate;
        try {
          validate = compileForeignSchema(schema);
        } catch {
          continue; // A params schema that does not compile is reported by the core schema.
        }
        if (!validate(value)) {
          for (const issue of schemaIssues(validate.errors)) add('metadata-params', where + issue.pointer, `param "${name}" ${issue.message}`);
        }
      }
    });
  }
  return diagnostics;
}
