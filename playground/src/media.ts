import { partsToJson, type FilePart, type Part, type TurnInput, type WirePart } from '@crewcompose/adapter';
import { LIMITS, RequestError } from './sandbox.ts';

const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
const MB = 1_000_000;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Strict base64, decoded; undefined when it is not. A single character class, so it does not
 * backtrack: the adapter core's `decodeBase64` regex overflows the stack on inputs of a few MB.
 */
function decode(text: string): Uint8Array | undefined {
  if (text.length % 4 !== 0 || !BASE64.test(text)) return undefined;
  return new Uint8Array(Buffer.from(text, 'base64'));
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The files a visitor attached to a turn, from their wire form (`{ type: 'file', media_type,
 * data: <base64>, name? }`), held to the playground's upload limits before the agent runs:
 * at most `LIMITS.media.parts` files, `LIMITS.media.partBytes` each and `LIMITS.media.turnBytes`
 * in all. URL parts are refused: the playground never fetches media on anyone's behalf.
 */
export function uploadedParts(value: unknown): FilePart[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new RequestError('parts must be a list of file parts');
  const { parts: maxParts, partBytes, turnBytes } = LIMITS.media;
  if (value.length > maxParts) throw new RequestError(`a turn can carry at most ${maxParts} files`);
  let total = 0;
  return value.map((raw, i) => {
    const at = `part ${i + 1}`;
    if (!isObject(raw) || raw.type !== 'file') throw new RequestError(`${at}: only file parts can be attached; the message text goes in "text"`);
    if (raw.url !== undefined) throw new RequestError(`${at}: the playground does not fetch URLs; attach the file itself`);
    const mediaType = typeof raw.media_type === 'string' ? raw.media_type.trim().toLowerCase() : '';
    if (!MEDIA_TYPE.test(mediaType)) throw new RequestError(`${at}: media_type must be a media type such as image/png`);
    if (raw.name !== undefined && (typeof raw.name !== 'string' || raw.name.length > 200)) throw new RequestError(`${at}: name must be a string of at most 200 characters`);
    const name = raw.name as string | undefined;
    const label = name ? `"${name}"` : at;
    if (typeof raw.data !== 'string' || raw.data === '') throw new RequestError(`${label}: data must be the file's bytes in base64`);
    // Refuse before decoding anything much larger than the limit.
    if (raw.data.length > Math.ceil(partBytes / 3) * 4 + 4) throw new RequestError(`${label} is over ${partBytes / MB} MB; files are limited to ${partBytes / MB} MB each`);
    const data = decode(raw.data);
    if (!data) throw new RequestError(`${label}: data is not valid base64`);
    if (data.byteLength > partBytes) throw new RequestError(`${label} is over ${partBytes / MB} MB; files are limited to ${partBytes / MB} MB each`);
    total += data.byteLength;
    if (total > turnBytes) throw new RequestError(`the files are over ${turnBytes / MB} MB together; a turn can carry ${turnBytes / MB} MB`);
    return { type: 'file', media_type: mediaType, data, ...(name ? { name } : {}) };
  });
}

/** A turn's input: the text alone, exactly as before, unless files are attached; then the text part (if any) and the files, in order. */
export function turnInput(text: string, files: FilePart[]): TurnInput {
  if (files.length === 0) return text;
  return [...(text.trim() === '' ? [] : [{ type: 'text', text } as Part]), ...files];
}

/** A reply's parts in wire form, only when it has files: a text-only reply streams as before. */
export function replyParts(parts: readonly Part[] | undefined): { parts?: WirePart[] } {
  return parts?.some((p) => p.type === 'file') ? { parts: partsToJson(parts) } : {};
}
