import type { Json } from './types.ts';
import { $, P, S } from './state.ts';
import { esc } from './utils.ts';
import { mainDoc } from './parse.ts';
import { acceptOf, inputAccepts, modalityOf } from './io.ts';

/* ===================================================================== attachments and returned media */

/** A file the visitor attached to the next turn. `data` is base64, as the runner takes it. */
export interface Attachment {
  name: string;
  type: string;
  size: number;
  data: string;
  /** An object URL for the chip's thumbnail and the sent message. */
  url: string;
}

/** The playground's upload limits; the runner's /status says them, and enforces them again. */
export function limits(): { parts: number; partBytes: number; turnBytes: number } {
  return S.status?.limits?.media ?? { parts: 4, partBytes: 5_000_000, turnBytes: 12_000_000 };
}

export const attachments: Attachment[] = [];

export function size(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(bytes < 10_000 ? 1 : 0)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/** Whether the current file set can take attachments: single agents only, as the runner requires. */
export const canAttach = () => P().kind === 'agent' && mainDoc()?.spec === 'agent/v1';

function base64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/** Add files to the next turn, within the upload limits. Returns why any were left out. */
export async function attach(files: Iterable<File>): Promise<string[]> {
  const refused: string[] = [];
  if (!canAttach()) return ['crews take text only in the playground'];
  const max = limits();
  for (const file of files) {
    const used = attachments.reduce((n, a) => n + a.size, 0);
    if (attachments.length >= max.parts) refused.push(`${file.name}: a turn carries at most ${max.parts} files`);
    else if (file.size > max.partBytes) refused.push(`${file.name} is ${size(file.size)}; files are limited to ${size(max.partBytes)}`);
    else if (used + file.size > max.turnBytes) refused.push(`${file.name}: a turn carries ${size(max.turnBytes)} in all`);
    else {
      const type = (file.type || 'application/octet-stream').toLowerCase();
      attachments.push({ name: file.name, type, size: file.size, data: await base64(file), url: URL.createObjectURL(file) });
    }
  }
  renderAttachments();
  return refused;
}

export function detach(index: number): void {
  const [gone] = attachments.splice(index, 1);
  if (gone) URL.revokeObjectURL(gone.url);
  renderAttachments();
}

/** Take the attachments for a turn being sent: the composer empties, the message keeps them. */
export function takeAttachments(): Attachment[] {
  const taken = attachments.splice(0);
  renderAttachments();
  return taken;
}

export function clearAttachments(): void {
  for (const a of attachments.splice(0)) URL.revokeObjectURL(a.url);
  renderAttachments();
}

/** The chips above the composer, and the attach button's state. */
export function renderAttachments(): void {
  const doc = mainDoc();
  const button = $('attachBtn') as HTMLButtonElement;
  const ok = canAttach();
  button.disabled = !ok || S.busy;
  button.title = ok ? `Attach images, audio, video or files (at most ${limits().parts}, ${size(limits().partBytes)} each)` : 'Crews take text only in the playground';
  ($('fileInput') as HTMLInputElement).accept = acceptOf(doc);
  const chips = attachments
    .map((a, i) => {
      const outside = !inputAccepts(doc, a.type);
      const thumb = modalityOf(a.type) === 'image' ? `<img src="${esc(a.url)}" alt="">` : `<span class="kind">${esc(modalityOf(a.type))}</span>`;
      return `<span class="att"${outside ? ' data-outside' : ''} title="${esc(outside ? `${a.type} is outside this agent's io.input: the runtime will refuse the turn` : a.type)}">${thumb}<span class="nm">${esc(a.name)}</span><span class="meta">${esc(a.type)} · ${size(a.size)}</span><button data-detach="${i}" aria-label="Remove ${esc(a.name)}">×</button></span>`;
    })
    .join('');
  const el = $('attachments');
  el.hidden = attachments.length === 0;
  el.innerHTML = chips;
}

/** The files a visitor sent, shown in their message. */
export function sentMedia(sent: Attachment[]): string {
  if (sent.length === 0) return '';
  return `<div class="media">${sent.map((a) => (modalityOf(a.type) === 'image' ? `<img src="${esc(a.url)}" alt="${esc(a.name)}">` : `<span class="file">${esc(a.name)} · ${size(a.size)}</span>`)).join('')}</div>`;
}

function blobUrl(part: Json, type: string): { url: string; bytes: number } {
  const bin = atob(String(part.data ?? ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { url: URL.createObjectURL(new Blob([bytes], { type })), bytes: bytes.length };
}

/** A reply's file parts: images inline, audio and video with players, anything else as a download. */
export function replyMedia(parts: Json[] | undefined): string {
  const files = (parts ?? []).filter((p) => p?.type === 'file' && typeof p.data === 'string' && typeof p.media_type === 'string');
  if (files.length === 0) return '';
  const items = files.map((p) => {
    const modality = modalityOf(p.media_type);
    // Only image/audio/video render inline; anything else downloads as an opaque blob, never as the agent-supplied media type, so it cannot be opened as same-origin HTML/script content.
    const { url, bytes } = blobUrl(p, modality === 'file' ? 'application/octet-stream' : p.media_type);
    const name = String(p.name ?? `${modality}.${String(p.media_type).split('/')[1]?.replace(/[^a-z0-9]/g, '') || 'bin'}`);
    const caption = `<figcaption>${esc(name)} · ${esc(p.media_type)} · ${size(bytes)}</figcaption>`;
    switch (modality) {
      case 'image':
        return `<figure><img src="${esc(url)}" alt="${esc(name)}">${caption}</figure>`;
      case 'audio':
        return `<figure><audio controls src="${esc(url)}"></audio>${caption}</figure>`;
      case 'video':
        return `<figure><video controls src="${esc(url)}"></video>${caption}</figure>`;
      default:
        return `<figure><a class="file" href="${esc(url)}" download="${esc(name)}">Download ${esc(name)}</a>${caption}</figure>`;
    }
  });
  return `<div class="media">${items.join('')}</div>`;
}
