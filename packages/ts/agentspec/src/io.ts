import { isObject, pointer } from './locations.ts';
import { holes } from './template.ts';

/** The named modalities of `io`, besides text. A file part's modality comes from its media type. */
export const MODALITIES = ['image', 'audio', 'video', 'file'] as const;

const MEDIA_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/(\*|[a-z0-9][a-z0-9!#$&^_.+-]*)$/;
const TOP_LEVEL: ReadonlySet<string> = new Set(['image', 'audio', 'video']);

/** One `io` rule a JSON Schema cannot express. */
export interface IoIssue {
  pointer: string;
  message: string;
}

/**
 * The `io` rules beyond the schema (SPEC.md §5.4): an `image`, `audio` or `video` pattern
 * must name that top-level type, a `file` pattern must not name one of them, and a file
 * param's `contentMediaType` must be a media type pattern with `base64` as its only encoding,
 * and no template hole names a file param itself, which would put the file into text.
 */
export function ioIssues(doc: Record<string, unknown>): IoIssue[] {
  const issues: IoIssue[] = [];
  if (isObject(doc.io)) {
    for (const direction of ['input', 'output'] as const) {
      const block = doc.io[direction];
      if (!isObject(block)) continue;
      for (const modality of MODALITIES) {
        const spec = block[modality];
        if (!isObject(spec) || !Array.isArray(spec.types)) continue;
        spec.types.forEach((type, i) => {
          if (typeof type !== 'string' || !MEDIA_PATTERN.test(type)) return;
          const top = type.slice(0, type.indexOf('/'));
          const at = pointer(['io', direction, modality, 'types', String(i)]);
          if (modality !== 'file' && top !== modality) issues.push({ pointer: at, message: `"${type}" is not an ${modality} type; ${modality} patterns start with "${modality}/"` });
          if (modality === 'file' && TOP_LEVEL.has(top)) issues.push({ pointer: at, message: `"${type}" belongs under ${top}, not file` });
        });
      }
    }
  }
  if (isObject(doc.params)) {
    for (const [name, schema] of Object.entries(doc.params)) {
      if (!isObject(schema) || schema.contentMediaType === undefined) continue;
      const at = pointer(['params', name]);
      if (typeof schema.contentMediaType !== 'string' || !MEDIA_PATTERN.test(schema.contentMediaType)) {
        issues.push({ pointer: `${at}/contentMediaType`, message: 'a file param\'s contentMediaType must be a media type or pattern, e.g. application/pdf or image/*' });
      }
      if (schema.contentEncoding !== undefined && schema.contentEncoding !== 'base64') {
        issues.push({ pointer: `${at}/contentEncoding`, message: 'a file param\'s contentEncoding must be base64 (or absent, for a URL)' });
      }
    }
  }
  issues.push(...fileHoles(doc));
  return issues;
}

/** The strings agent/v1 fills as templates (SPEC.md §5.2), with their pointers. */
function templateSites(doc: Record<string, unknown>): { pointer: string; text: string }[] {
  const sites: { pointer: string; text: string }[] = [];
  const walk = (value: unknown, path: (string | number)[]): void => {
    if (typeof value === 'string') sites.push({ pointer: pointer(path.map(String)), text: value });
    else if (Array.isArray(value)) value.forEach((item, i) => walk(item, [...path, i]));
    else if (isObject(value)) for (const [key, item] of Object.entries(value)) walk(item, [...path, key]);
  };
  walk(doc.prompt, ['prompt']);
  if (isObject(doc.tools)) for (const [name, tool] of Object.entries(doc.tools)) if (isObject(tool)) walk(tool.description, ['tools', name, 'description']);
  if (isObject(doc.mcp)) for (const [name, server] of Object.entries(doc.mcp)) if (isObject(server)) walk(server.headers, ['mcp', name, 'headers']);
  for (const section of ['hooks', 'guards'] as const) {
    const byEvent = doc[section];
    if (!isObject(byEvent)) continue;
    for (const [event, entries] of Object.entries(byEvent)) {
      if (Array.isArray(entries)) entries.forEach((entry, i) => isObject(entry) && walk(entry.with, [section, event, i, 'with']));
    }
  }
  return sites;
}

/** Holes that name a file param itself (`{{params.photo}}`) rather than its `media_type`, `size`, `name` or `url`. */
function fileHoles(doc: Record<string, unknown>): IoIssue[] {
  const files = isObject(doc.params) ? Object.entries(doc.params).filter(([, schema]) => isObject(schema) && schema.contentMediaType !== undefined).map(([name]) => name) : [];
  if (files.length === 0) return [];
  const issues: IoIssue[] = [];
  for (const site of templateSites(doc)) {
    for (const expression of holes(site.text)) {
      const [root, name, ...rest] = expression.replace(/\?$/, '').split('.');
      if (root === 'params' && name !== undefined && rest.length === 0 && files.includes(name)) {
        issues.push({ pointer: site.pointer, message: `"{{${expression}}}" would put the file param "${name}" into text; use {{params.${name}.media_type}}, .size or .name` });
      }
    }
  }
  return issues;
}
