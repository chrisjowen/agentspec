import { MediaError } from '../errors.ts';
import { decodeBase64, fileParts, type FilePart, type Part, type TurnInput } from '../media.ts';
import type { Attachment, Envelope } from './types.ts';

/** Whether an attachment's content is text rather than base64. */
const isText = (mediaType: string): boolean => mediaType.toLowerCase().startsWith('text/');

/** An attachment as a file part: `text/*` content is text, anything else base64 (invalid base64 refuses the message). */
export function attachmentToPart(attachment: Attachment): FilePart {
  if (isText(attachment.mediaType)) return { type: 'file', media_type: attachment.mediaType, data: new TextEncoder().encode(attachment.content), name: attachment.name };
  const data = decodeBase64(attachment.content);
  if (!data) throw new MediaError([`attachment "${attachment.name}": invalid base64 content`]);
  return { type: 'file', media_type: attachment.mediaType, data, name: attachment.name };
}

/** A file part with bytes as an attachment. A URL part has no content to attach, so it is left out. */
export function partToAttachment(part: FilePart, index: number): Attachment | undefined {
  if (!part.data) return undefined;
  const content = isText(part.media_type) ? new TextDecoder().decode(part.data) : Buffer.from(part.data).toString('base64');
  return { name: part.name ?? `attachment-${index + 1}`, mediaType: part.media_type, content };
}

/** The file parts of a reply as attachments: none when it has no files. */
export function attachmentsOf(parts: readonly Part[] | undefined): { attachments?: Attachment[] } {
  const attachments = fileParts(parts ?? []).flatMap((part, i) => partToAttachment(part, i) ?? []);
  return attachments.length > 0 ? { attachments } : {};
}

/** What a member is sent for a message: its text, then its attachments as file parts. */
export function messageInput(message: Envelope): TurnInput {
  if (message.attachments.length === 0) return message.content;
  return [{ type: 'text', text: message.content }, ...message.attachments.map(attachmentToPart)];
}
