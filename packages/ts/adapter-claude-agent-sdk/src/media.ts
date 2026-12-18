import { MediaError, type FilePart, type Part } from '@crewcompose/adapter';

type Json = Record<string, any>;

/** The image types the Messages API takes. */
export const IMAGE_TYPES: readonly string[] = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

const isText = (mediaType: string) => mediaType.startsWith('text/');

/** Why Claude Code cannot carry a file part in a user message, or undefined when it can. */
function refusal(part: FilePart): string | undefined {
  if (part.media_type.startsWith('image/')) return IMAGE_TYPES.includes(part.media_type) ? undefined : `${part.media_type}: Claude takes ${IMAGE_TYPES.join(', ')} images`;
  if (part.media_type === 'application/pdf' || isText(part.media_type)) return undefined;
  return `${part.media_type}: Claude takes PDF and text documents`;
}

const base64 = (part: FilePart) => Buffer.from(part.data ?? new Uint8Array()).toString('base64');

/**
 * Message parts as Messages API content blocks for a Claude Code user message: images as
 * `image` blocks, PDFs and text files as `document` blocks. A part Claude cannot take throws
 * `MediaError` before anything is sent.
 */
export function userContent(parts: readonly Part[]): Json[] {
  const problems = parts.flatMap((p) => (p.type === 'file' ? [refusal(p)].filter((r): r is string => r !== undefined) : []));
  if (problems.length > 0) throw new MediaError(problems.map((p) => `claude-agent-sdk: ${p}`));
  return parts.map((part): Json => {
    if (part.type === 'text') return { type: 'text', text: part.text };
    const title = part.name !== undefined ? { title: part.name } : {};
    if (part.media_type.startsWith('image/')) return { type: 'image', source: { type: 'base64', media_type: part.media_type, data: base64(part) } };
    if (isText(part.media_type)) return { type: 'document', source: { type: 'text', media_type: 'text/plain', data: Buffer.from(part.data ?? new Uint8Array()).toString('utf8') }, ...title };
    return { type: 'document', source: { type: 'base64', media_type: part.media_type, data: base64(part) }, ...title };
  });
}

/**
 * A tool result's parts as MCP content for the in-process tools server. Claude Code shows
 * the model MCP images; any other file makes the call fail, so the model is told.
 */
export function mcpContent(tool: string, parts: readonly Part[]): Json[] {
  const other = parts.filter((p): p is FilePart => p.type === 'file' && !IMAGE_TYPES.includes(p.media_type));
  if (other.length > 0) throw new MediaError(other.map((p) => `tool "${tool}" returned ${p.media_type}; claude-agent-sdk carries only ${IMAGE_TYPES.join(', ')} images in tool results`));
  return parts.map((part) => (part.type === 'text' ? { type: 'text', text: part.text } : { type: 'image', data: base64(part), mimeType: part.media_type }));
}

/** The blocks of a tool response as a PostToolUse hook sees it: a content array, or an object with one. */
export function responseBlocks(response: unknown): Json[] | undefined {
  if (Array.isArray(response)) return response as Json[];
  const content = (response as { content?: unknown } | null | undefined)?.content;
  return Array.isArray(content) ? (content as Json[]) : undefined;
}

/** File parts of tool response blocks: MCP `image`/`audio` content, MCP blob resources, and Messages API `image`/`document` blocks. */
export function responseFiles(blocks: readonly Json[]): FilePart[] {
  const files: FilePart[] = [];
  const file = (media_type: unknown, data: unknown, name?: unknown) => {
    if (typeof data !== 'string') return;
    files.push({ type: 'file', media_type: typeof media_type === 'string' ? media_type : 'application/octet-stream', data: new Uint8Array(Buffer.from(data, 'base64')), ...(typeof name === 'string' ? { name } : {}) });
  };
  for (const block of blocks) {
    if ((block?.type === 'image' || block?.type === 'audio') && block.data !== undefined) file(block.mimeType, block.data);
    else if ((block?.type === 'image' || block?.type === 'document') && block.source?.type === 'base64') file(block.source.media_type, block.source.data, block.title);
    else if (block?.type === 'resource' && block.resource?.blob !== undefined) file(block.resource.mimeType, block.resource.blob, block.resource.uri);
  }
  return files;
}

/** Text of tool response content: text blocks; media blocks travel as parts, anything else as JSON. */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return JSON.stringify(content);
  return content
    .filter((c) => !(responseFiles([c]).length > 0))
    .map((c) => (typeof c?.text === 'string' ? c.text : JSON.stringify(c)))
    .join('\n');
}
