import { Ajv2020 } from 'ajv/dist/2020.js';
import { ParamsError } from './errors.ts';
import { decodeBase64, mediaMatches, type FilePart } from './media.ts';
import type { JsonSchema, ResolvedAgent } from './types.ts';

const ajv = new Ajv2020({ allErrors: true, strict: false, useDefaults: true, validateFormats: false });

const isFileParam = (schema: JsonSchema): boolean => typeof schema.contentMediaType === 'string';
const isBase64Param = (schema: JsonSchema): boolean => isFileParam(schema) && schema.contentEncoding === 'base64';

function isFilePart(value: unknown): value is FilePart {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as { type?: unknown; media_type?: unknown; data?: unknown; url?: unknown };
  if (v.type !== 'file' || typeof v.media_type !== 'string') return false;
  return (v.data instanceof Uint8Array) !== (typeof v.url === 'string');
}

/**
 * A file param supplied as a {@link FilePart}, in the form its schema takes: base64 for
 * `contentEncoding: base64`, else the URL. Its media type must match `contentMediaType`.
 */
function fileValue(key: string, schema: JsonSchema, part: FilePart, problems: string[]): unknown {
  const pattern = String(schema.contentMediaType);
  if (!mediaMatches(pattern, part.media_type)) problems.push(`param "${key}": ${part.media_type} does not match contentMediaType ${pattern}`);
  if (isBase64Param(schema) && part.data) return Buffer.from(part.data).toString('base64');
  if (!isBase64Param(schema) && part.url !== undefined) return part.url;
  problems.push(`param "${key}": give ${isBase64Param(schema) ? 'the file\'s bytes' : 'a URL'} for this file param`);
  return undefined;
}

/**
 * Validate supplied params against the agent's `params` schemas, applying defaults.
 * A param without a `default` is required; params the agent does not declare are rejected.
 * A file param (agent/v1 §5.1) may be supplied as a file part, and its base64 must decode.
 */
export function validateParams(agent: ResolvedAgent, supplied: Record<string, unknown>): Record<string, unknown> {
  const declared = agent.params;
  const problems: string[] = [];
  const params: Record<string, unknown> = {};
  for (const key of Object.keys(supplied)) if (!Object.hasOwn(declared, key)) problems.push(`unknown param "${key}"`);
  for (const [key, schema] of Object.entries(declared)) {
    if (Object.hasOwn(supplied, key)) params[key] = isFileParam(schema) && isFilePart(supplied[key]) ? fileValue(key, schema, supplied[key], problems) : supplied[key];
    else if (Object.hasOwn(schema, 'default')) params[key] = structuredClone(schema.default);
    else {
      problems.push(`param "${key}" is required`);
      continue;
    }
    const validate = ajv.compile(schema);
    if (!validate(params[key])) {
      for (const e of validate.errors ?? []) problems.push(`param "${key}"${e.instancePath}: ${e.message ?? 'is invalid'}`);
    } else if (isBase64Param(schema) && typeof params[key] === 'string' && !decodeBase64(params[key])) {
      problems.push(`param "${key}": is not valid base64`);
    }
  }
  if (problems.length > 0) throw new ParamsError(problems);
  return params;
}

/**
 * Params as templates, `when:` conditions, prompts, extension appliers and guards see them: a
 * file param is described (its media type and size, or its URL), never inlined (SPEC.md §5.1).
 * A file the host supplied as a part keeps its own media type and name.
 */
export function describeParams(agent: ResolvedAgent, params: Record<string, unknown>, supplied: Record<string, unknown> = {}): Record<string, unknown> {
  const described: Record<string, unknown> = { ...params };
  for (const [key, schema] of Object.entries(agent.params)) {
    if (!isFileParam(schema) || typeof params[key] !== 'string') continue;
    const value = params[key];
    const part = isFilePart(supplied[key]) ? supplied[key] : undefined;
    described[key] = {
      type: 'file',
      media_type: part?.media_type ?? schema.contentMediaType,
      ...(isBase64Param(schema) ? { size: decodeBase64(value)?.byteLength ?? 0 } : { url: value }),
      ...(part?.name !== undefined ? { name: part.name } : {}),
    };
  }
  return described;
}
