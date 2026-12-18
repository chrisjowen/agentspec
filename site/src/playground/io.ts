import type { HarnessId, Json, Support } from './types.ts';
import { $, S } from './state.ts';
import { esc } from './utils.ts';
import { HARNESSES } from './harnesses.ts';
import { mainDoc } from './parse.ts';

/* ===================================================================== io: media in and out (agent/v1 §5.4) */

export const MODALITIES = ['image', 'audio', 'video', 'file'] as const;
export type Modality = (typeof MODALITIES)[number];
type Direction = 'input' | 'output';

/** One io capability flag an agent needs: `io.input.image` is the README row `io: image input`. */
export interface IoNeed {
  direction: Direction;
  modality: Modality;
  /** The capability matrix row's label, as the adapter READMEs print it. */
  label: string;
  /** The media type patterns it accepts; empty means any of that modality. */
  types: string[];
}

/** A file's modality from its media type, as the adapter core decides it. */
export function modalityOf(mediaType: string): Modality {
  const top = mediaType.slice(0, mediaType.indexOf('/')).toLowerCase();
  return top === 'image' || top === 'audio' || top === 'video' ? top : 'file';
}

/** Whether a media type matches a pattern: `type/subtype` exactly, or `type/*`. */
export function mediaMatches(pattern: string, mediaType: string): boolean {
  const type = mediaType.split(';')[0]!.trim().toLowerCase();
  return pattern.endsWith('/*') ? type.startsWith(pattern.slice(0, -1)) : type === pattern;
}

/** The io flags an agent document declares: one per modality that is neither absent nor false. */
export function ioNeeds(doc: Json | undefined): IoNeed[] {
  const needs: IoNeed[] = [];
  for (const direction of ['input', 'output'] as const) {
    const block = doc?.io?.[direction];
    if (!block || typeof block !== 'object') continue;
    for (const modality of MODALITIES) {
      const value = block[modality];
      if (value === undefined || value === null || value === false) continue;
      const types = Array.isArray(value?.types) ? value.types.map(String) : [];
      needs.push({ direction, modality, label: `io: ${modality} ${direction}`, types });
    }
  }
  return needs;
}

/** The agent's io block in effect for input: what an attached file is checked against. */
export function inputAccepts(doc: Json | undefined, mediaType: string): boolean {
  const need = ioNeeds(doc).find((n) => n.direction === 'input' && n.modality === modalityOf(mediaType));
  return !!need && (need.types.length === 0 || need.types.some((t) => mediaMatches(t, mediaType)));
}

/** The `accept` attribute for the file picker: what the agent's io.input takes. */
export function acceptOf(doc: Json | undefined): string {
  return ioNeeds(doc)
    .filter((n) => n.direction === 'input')
    .flatMap((n) => (n.types.length ? n.types : n.modality === 'file' ? [] : [`${n.modality}/*`]))
    .join(',');
}

/**
 * How a harness carries one io flag, from its capability matrix (the adapter README's table, the
 * data the harness pages use). A matrix without the row cannot carry it: the core refuses the agent.
 */
export function ioSupport(harness: HarnessId, label: string): { support: Support; how: string } {
  const row = (S.data.rows[harness] ?? []).find((r) => r.part === label);
  return row ? { support: row.support, how: row.how } : { support: 'unsupported', how: 'not in its capability matrix' };
}

/** Whether a harness carries every io flag the agent needs. */
export function carries(harness: HarnessId, needs: IoNeed[]): boolean {
  return needs.every((n) => ioSupport(harness, n.label).support !== 'unsupported');
}

const list = (needs: IoNeed[], direction: Direction) =>
  needs
    .filter((n) => n.direction === direction)
    .map((n) => (n.types.length ? `${n.modality} (${n.types.join(', ')})` : n.modality))
    .join(', ');

/** The io table for the harness map: each flag the agent needs, on every harness. */
export function ioTable(): string {
  const needs = ioNeeds(mainDoc());
  if (mainDoc()?.spec !== 'agent/v1') return '';
  const ids = Object.keys(HARNESSES) as HarnessId[];
  if (needs.length === 0) return '<h4>Media (io)</h4><p>Text in, text out: no <code>io</code> block, so every harness carries it.</p>';
  const head = `<tr><td>flag</td>${ids.map((h) => `<td>${esc(HARNESSES[h].short)}</td>`).join('')}</tr>`;
  const rows = needs
    .map((n) => `<tr><td>io.${n.direction}.${n.modality}</td>${ids.map((h) => {
      const s = ioSupport(h, n.label);
      return `<td title="${esc(s.how)}"><span class="sup" data-s="${s.support}">${s.support}</span></td>`;
    }).join('')}</tr>`)
    .join('');
  return `<h4>Media (io)</h4><p>Each <code>io</code> modality needs its flag in the harness's capability matrix. A harness without it refuses the agent at load time rather than drop the media. Media tokens are in each model call's cost, so they show in the trace and the session's total.</p><table class="maptable io-table">${head}${rows}</table>`;
}

/** The strip above the composer: what the agent takes and gives, and which harnesses carry it. */
export function renderIo(): void {
  const el = $('ioStrip');
  const doc = mainDoc();
  const needs = ioNeeds(doc);
  if (doc?.spec !== 'agent/v1' || needs.length === 0) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  const takes = list(needs, 'input');
  const gives = list(needs, 'output');
  const pills = (Object.keys(HARNESSES) as HarnessId[])
    .map((h) => {
      const ok = carries(h, needs);
      const missing = needs.filter((n) => ioSupport(h, n.label).support === 'unsupported').map((n) => `io.${n.direction}.${n.modality}`);
      const title = ok ? `${HARNESSES[h].name} carries this agent's io` : `${HARNESSES[h].name} cannot carry ${missing.join(', ')}: it refuses the agent at load time`;
      return `<span class="sup" data-s="${ok ? 'native' : 'unsupported'}" title="${esc(title)}"${h === S.harness ? ' data-current' : ''}>${esc(HARNESSES[h].short)}</span>`;
    })
    .join('');
  el.hidden = false;
  el.innerHTML = `<span class="io-what">${takes ? `Takes <b>${esc(takes)}</b>` : ''}${takes && gives ? ' · ' : ''}${gives ? `gives <b>${esc(gives)}</b>` : ''}</span><span class="io-who"><span>Carried by</span>${pills}</span>`;
}
