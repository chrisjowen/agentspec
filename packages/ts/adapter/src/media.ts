import { MediaError } from './errors.ts';
import type { IoDirection, IoSpec, ModalitySpec } from './types.ts';

/** A piece of text in a message. */
export interface TextPart {
  type: 'text';
  text: string;
}

/** A file in a message: its media type and either its bytes or a URL the host may fetch. */
export interface FilePart {
  type: 'file';
  media_type: string;
  data?: Uint8Array;
  url?: string;
  name?: string;
}

/** One part of a message (agent/v1 §5.5): text, or a file. */
export type Part = TextPart | FilePart;

/** What a turn takes: a string (one text part) or parts, in order. */
export type TurnInput = string | Part[];

export type Modality = 'image' | 'audio' | 'video' | 'file';

/** A file part as hooks and guards see it: never its bytes. */
export interface PartInfo {
  type: 'file';
  media_type: string;
  size?: number;
  name?: string;
  url?: string;
}

/** A part in its JSON form: `data` is base64. */
export type WirePart = { type: 'text'; text: string } | { type: 'file'; media_type: string; data?: string; url?: string; name?: string };

/** Fetches the bytes of a URL part. Hosts supply one to allow URL parts; without it they are refused. */
export type MediaFetcher = (url: string, part: FilePart) => Promise<Uint8Array>;

export const MODALITIES: readonly Modality[] = ['image', 'audio', 'video', 'file'];

/** A file's modality from its media type: `image/*`, `audio/*`, `video/*`, or `file` for anything else. */
export function modalityOf(mediaType: string): Modality {
  const top = mediaType.slice(0, mediaType.indexOf('/')).toLowerCase();
  return top === 'image' || top === 'audio' || top === 'video' ? top : 'file';
}

/** Whether a media type matches a pattern: `type/subtype` exactly, or `type/*`. */
export function mediaMatches(pattern: string, mediaType: string): boolean {
  const type = mediaType.split(';')[0]!.trim().toLowerCase();
  if (pattern.endsWith('/*')) return type.startsWith(pattern.slice(0, -1));
  return type === pattern;
}

const UNITS: Record<string, number> = { b: 1, kb: 1_000, mb: 1_000_000, gb: 1_000_000_000 };

/** `max_bytes` in bytes: an integer, or `512kb`, `10mb`, `1gb` (decimal units). */
export function parseBytes(value: number | string): number {
  if (typeof value === 'number') return value;
  const match = /^([1-9][0-9]*)([kmg]?b)$/i.exec(value);
  if (!match) throw new Error(`invalid byte size "${value}"`);
  return Number(match[1]) * UNITS[match[2]!.toLowerCase()]!;
}

function modality(value: unknown): ModalitySpec | undefined {
  if (value === true) return {};
  if (value === false || value === undefined || value === null || typeof value !== 'object') return undefined;
  const spec = value as { types?: string[]; max_bytes?: number | string; max_parts?: number };
  return {
    ...(spec.types ? { types: spec.types } : {}),
    ...(spec.max_bytes !== undefined ? { maxBytes: parseBytes(spec.max_bytes) } : {}),
    ...(spec.max_parts !== undefined ? { maxParts: spec.max_parts } : {}),
  };
}

function direction(value: unknown): IoDirection {
  const block = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const result: IoDirection = { text: block.text !== false };
  for (const name of MODALITIES) {
    const spec = modality(block[name]);
    if (spec) result[name] = spec;
  }
  return result;
}

/** `io:` after parsing, with defaults: absent means text in, text out. */
export function resolveIo(io: unknown): IoSpec {
  const block = (io && typeof io === 'object' ? io : {}) as Record<string, unknown>;
  return { input: direction(block.input), output: direction(block.output) };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function isPart(value: unknown): value is Part {
  if (!isObject(value)) return false;
  if (value.type === 'text') return typeof value.text === 'string';
  if (value.type !== 'file' || typeof value.media_type !== 'string') return false;
  return (value.data instanceof Uint8Array) !== (typeof value.url === 'string');
}

/** Whether a tool's return value is parts (a non-empty array of text and file parts) rather than a value to send as JSON. */
export function isParts(value: unknown): value is Part[] {
  return Array.isArray(value) && value.length > 0 && value.every(isPart);
}

/** A turn's input as parts: a string is one text part. A file part must have exactly one of `data` and `url`. */
export function normaliseInput(input: TurnInput): Part[] {
  if (typeof input === 'string') return [{ type: 'text', text: input }];
  for (const part of input) {
    if (part.type === 'text' && typeof part.text === 'string') continue;
    if (part.type === 'file' && typeof part.media_type === 'string' && (part.data !== undefined) !== (part.url !== undefined)) continue;
    throw new MediaError([`invalid part ${JSON.stringify(part.type === 'file' ? { ...part, data: part.data ? '<bytes>' : undefined } : part)}: a file part has a media_type and exactly one of data and url`]);
  }
  return input;
}

/** The text parts joined with newlines. */
export function textOf(parts: readonly Part[]): string {
  return parts.filter((p): p is TextPart => p.type === 'text').map((p) => p.text).join('\n');
}

export function fileParts(parts: readonly Part[]): FilePart[] {
  return parts.filter((p): p is FilePart => p.type === 'file');
}

/** A file part as hooks and guards see it. */
export function partInfo(part: FilePart): PartInfo {
  return {
    type: 'file',
    media_type: part.media_type,
    ...(part.data ? { size: part.data.byteLength } : {}),
    ...(part.name !== undefined ? { name: part.name } : {}),
    ...(part.url !== undefined ? { url: part.url } : {}),
  };
}

/** Event data and `match: { media }` subject for an event's file parts: nothing when there are none. */
export function mediaOf(parts: readonly Part[]): { data: { parts?: PartInfo[] }; media?: string[] } {
  const files = fileParts(parts);
  if (files.length === 0) return { data: {} };
  return { data: { parts: files.map(partInfo) }, media: files.map((p) => p.media_type) };
}

/**
 * What is wrong with parts against one direction of `io`: a modality it does not carry, a media
 * type no pattern matches, a part over `max_bytes`, more parts than `max_parts`, or text it does not carry.
 * URL parts are checked for size once fetched.
 */
export function checkParts(io: IoDirection, parts: readonly Part[], where: string): string[] {
  const problems: string[] = [];
  const counts = new Map<Modality, number>();
  for (const part of parts) {
    if (part.type === 'text') {
      if (!io.text && part.text !== '') problems.push(`${where}: text is not accepted`);
      continue;
    }
    const kind = modalityOf(part.media_type);
    const spec = io[kind];
    const label = `${part.media_type}${part.name ? ` (${part.name})` : ''}`;
    if (!spec) {
      problems.push(`${where}: ${label} is ${kind}, which it does not accept`);
      continue;
    }
    if (spec.types && !spec.types.some((t) => mediaMatches(t, part.media_type))) problems.push(`${where}: ${label} matches none of ${spec.types.join(', ')}`);
    if (spec.maxBytes !== undefined && part.data && part.data.byteLength > spec.maxBytes) problems.push(`${where}: ${label} is ${part.data.byteLength} bytes, over max_bytes ${spec.maxBytes}`);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  for (const [kind, count] of counts) {
    const max = io[kind]?.maxParts;
    if (max !== undefined && count > max) problems.push(`${where}: ${count} ${kind} parts, over max_parts ${max}`);
  }
  return problems;
}

/** Fetch every URL part through the host's fetcher; without one a URL part is refused. */
export async function fetchParts(parts: Part[], fetcher: MediaFetcher | undefined, where: string): Promise<Part[]> {
  if (!parts.some((p) => p.type === 'file' && p.url !== undefined)) return parts;
  if (!fetcher) throw new MediaError([`${where}: a URL part needs a host that fetches media (the fetchMedia option)`]);
  return Promise.all(
    parts.map(async (part) => {
      if (part.type !== 'file' || part.url === undefined) return part;
      const { url: _url, ...rest } = part;
      return { ...rest, data: await fetcher(part.url, part) };
    }),
  );
}

/** Parts from their JSON form (base64 `data`); invalid base64 refuses the part. */
export function partsFromJson(parts: readonly WirePart[]): Part[] {
  return parts.map((p): Part => {
    if (p.type === 'text') return { type: 'text', text: p.text };
    const data = p.data !== undefined ? decodeBase64(p.data) : undefined;
    if (p.data !== undefined && !data) throw new MediaError([`part "${p.media_type}"${p.name ? ` (${p.name})` : ''}: data is not valid base64`]);
    return {
      type: 'file',
      media_type: p.media_type,
      ...(data ? { data } : {}),
      ...(p.url !== undefined ? { url: p.url } : {}),
      ...(p.name !== undefined ? { name: p.name } : {}),
    };
  });
}

/** Parts in their JSON form (base64 `data`). */
export function partsToJson(parts: readonly Part[]): WirePart[] {
  return parts.map((p): WirePart => {
    if (p.type === 'text') return { type: 'text', text: p.text };
    return {
      type: 'file',
      media_type: p.media_type,
      ...(p.data ? { data: Buffer.from(p.data).toString('base64') } : {}),
      ...(p.url !== undefined ? { url: p.url } : {}),
      ...(p.name !== undefined ? { name: p.name } : {}),
    };
  });
}

// No repeated groups: a backtracking pattern overflows the stack on inputs of a few megabytes.
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Strictly decode base64; undefined when it is not valid base64. */
export function decodeBase64(text: string): Uint8Array | undefined {
  const compact = text.replace(/\s+/g, '');
  return compact.length % 4 === 0 && BASE64.test(compact) ? new Uint8Array(Buffer.from(compact, 'base64')) : undefined;
}
