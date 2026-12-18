import { modalityOf, type FilePart, type Part } from '@crewcompose/adapter';

/** A LangChain content block, loosely: the standard v1 shapes this adapter reads and writes. */
export type Block = { type: string; [key: string]: unknown };

/** The LangChain standard block types that carry a file. */
export const MEDIA_BLOCKS: ReadonlySet<string> = new Set(['image', 'audio', 'video', 'file']);

/** Message parts as LangChain standard content blocks: a file becomes an `image`, `audio`, `video` or `file` data block. */
export function toBlocks(parts: readonly Part[]): Block[] {
  return parts.map((part): Block => {
    if (part.type === 'text') return { type: 'text', text: part.text };
    return {
      type: modalityOf(part.media_type),
      mimeType: part.media_type,
      ...(part.data ? { data: Buffer.from(part.data).toString('base64') } : { url: part.url }),
      ...(part.name !== undefined ? { metadata: { filename: part.name } } : {}),
    };
  });
}

/** A standard media block as a file part: its bytes (base64 or binary) or its URL. Undefined for a file id, which has neither. */
function filePart(block: Block): FilePart | undefined {
  const metadata = (block.metadata ?? {}) as { filename?: unknown; name?: unknown };
  const name = typeof metadata.filename === 'string' ? metadata.filename : typeof metadata.name === 'string' ? metadata.name : undefined;
  const media_type = typeof block.mimeType === 'string' ? block.mimeType : `${block.type === 'file' ? 'application' : block.type}/octet-stream`;
  const extra = name !== undefined ? { name } : {};
  if (typeof block.data === 'string') return { type: 'file', media_type, data: new Uint8Array(Buffer.from(block.data, 'base64')), ...extra };
  if (block.data instanceof Uint8Array) return { type: 'file', media_type, data: block.data, ...extra };
  if (typeof block.url === 'string') return { type: 'file', media_type, url: block.url, ...extra };
  return undefined;
}

/** Standard content blocks as message parts, in order: text blocks and media blocks; anything else (reasoning, tool calls) is not part of the message. */
export function fromBlocks(blocks: readonly Block[]): Part[] {
  const parts: Part[] = [];
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') parts.push({ type: 'text', text: block.text });
    else if (MEDIA_BLOCKS.has(block.type)) {
      const part = filePart(block);
      if (part) parts.push(part);
    }
  }
  return parts;
}

/** Whether content has a media block. */
export function hasMedia(blocks: readonly Block[]): boolean {
  return blocks.some((block) => MEDIA_BLOCKS.has(block.type));
}
