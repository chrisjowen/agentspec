import type { Json, Support, TraceEntry } from './types.ts';
import { $, H, P, S } from './state.ts';
import { esc, hostOf, short, usd } from './utils.ts';
import { mainDoc } from './parse.ts';

/* ===================================================================== trace */

const FILTERS: [string, string][] = [
  ['all', 'All'],
  ['hook', 'Hooks'],
  ['guard', 'Guards'],
  ['tool', 'Tools'],
  ['crew', 'Crew'],
  ['model', 'Model'],
];
const ICONS: Record<string, string> = { session: 'S', turn: 'T', model: 'M', hook: 'H', guard: 'G', tool: 'ƒ', crew: '⇄', ext: 'X', sandbox: '!', kest: 'K' };

/** The trace filters: Kest's appears once a file set uses it. */
const filters = (): [string, string][] => (S.preset === 'kest' || S.events.some((e) => e.kind === 'kest') ? [...FILTERS, ['kest', 'Kest']] : FILTERS);

function renderFilters(): void {
  const counts: Record<string, number> = {};
  S.events.forEach((e) => (counts[e.kind] = (counts[e.kind] ?? 0) + 1));
  $('filters').innerHTML = filters().map(([k, l]) => `<button aria-pressed="${S.filter === k}" data-filter="${k}">${l}<b>${k === 'all' ? S.events.length : (counts[k] ?? 0)}</b></button>`).join('');
}

function evHtml(e: TraceEntry): string {
  const t = `${(e.t / 1000).toFixed(2)}s`;
  const v = e.verdict ? `<span class="verdict-tag" data-v="${e.verdict}">${e.verdict}</span>` : '';
  const via = e.via ? `<div class="via"><span class="sup" data-s="${e.via[0]}">${e.via[0]}</span><span>${esc(e.via[1])}</span></div>` : '';
  const acts = e.ask && !e.ask.done ? `<div class="inline-acts"><button class="btn" data-primary data-approve="${e.ask.id}">Approve</button><button class="btn" data-danger data-decline="${e.ask.id}">Decline</button></div>` : '';
  return `<div class="ev k-${e.kind}" data-id="${e.id}"${e.verdict ? ` data-v="${e.verdict}"` : ''}><span class="t">${t}</span><span class="ic">${ICONS[e.kind] ?? '·'}</span><div class="body"><div class="line1"><span class="name">${esc(e.name)}</span>${v}<span class="what">${esc(e.what)}</span></div>${via}${acts}<pre>${esc(JSON.stringify(e.data ?? {}, null, 2))}</pre></div></div>`;
}

export function renderTrace(): void {
  renderFilters();
  const list = S.events.filter((e) => S.filter === 'all' || e.kind === S.filter);
  const tr = $('trace');
  tr.innerHTML = list.length ? list.map(evHtml).join('') : '<div class="none">Nothing yet. Send a message and the session, turn, hook, guard, tool and crew events appear here in the order the runtime fires them.</div>';
  tr.scrollTop = tr.scrollHeight;
  renderFoot();
}

function renderFoot(): void {
  const tools = S.events.filter((e) => e.kind === 'tool' && e.name === 'before_tool_call').length;
  const guards = S.events.filter((e) => e.kind === 'guard').length;
  const msgs = S.events.filter((e) => e.kind === 'crew' && e.name === 'before_message').length;
  $('traceFoot').innerHTML = `<span>events <b>${S.events.length}</b></span><span>tool calls <b>${tools}</b></span><span>guard checks <b>${guards}</b></span>${P().kind === 'crew' ? `<span>crew messages <b>${msgs}</b></span>` : ''}<span>tokens <b>${S.tokens.toLocaleString()}</b></span><span>cost <b>${usd(S.sessionUsd)}</b></span>`;
}

export function trace(entry: Omit<TraceEntry, 'id' | 't'>): TraceEntry {
  const e: TraceEntry = { id: ++S.seq, t: performance.now() - S.t0, ...entry };
  S.events.push(e);
  if (S.filter === 'all' || S.filter === e.kind) {
    const tr = $('trace');
    tr.querySelector('.none')?.remove();
    tr.insertAdjacentHTML('beforeend', evHtml(e));
    tr.scrollTop = tr.scrollHeight;
  }
  renderFilters();
  renderFoot();
  badge('dotTrace');
  return e;
}

export function badge(id: string): void {
  const view = ({ dotTrace: 'trace', dotChat: 'chat', dotConfig: 'config' } as Record<string, string>)[id];
  const narrow = matchMedia('(max-width: 759px)').matches;
  const mid = matchMedia('(max-width: 1239px)').matches;
  const shown = narrow ? document.body.dataset.view === view : mid ? view === 'chat' || document.body.dataset.side === view : true;
  if (shown) return;
  const d = $(id);
  d.dataset.on = '';
  d.textContent = String((parseInt(d.textContent ?? '', 10) || 0) + 1);
}

export const EVENT_KIND: Record<string, string> = {
  on_session_start: 'session',
  on_session_end: 'session',
  before_turn: 'turn',
  after_turn: 'turn',
  before_response: 'turn',
  before_tool_call: 'tool',
  after_tool_call: 'tool',
  on_crew_start: 'crew',
  on_crew_end: 'crew',
  before_message: 'crew',
  after_message: 'crew',
  on_round_end: 'crew',
  before_vote: 'crew',
};

/** Where the harness intercepted an event, for its trace line. */
export function viaOf(e: Json): [Support, string] {
  const h = H();
  switch (e.name) {
    case 'on_session_start':
    case 'on_session_end':
      return h.via.session;
    case 'before_turn':
    case 'after_turn':
      return h.via.turn;
    case 'before_response':
      return h.via.response;
    case 'before_tool_call':
      return h.via.toolBefore;
    case 'after_tool_call':
      return h.via.toolAfter;
    case 'before_message':
    case 'after_message': {
      const doc = mainDoc();
      const native = doc?.pattern === 'orchestrator@1' && doc.orchestrator?.mode !== 'coordinated' && h.crew.native_subagents && e.from !== 'user' && e.to !== 'user';
      return native ? ['native', 'delegation gate around the harness sub-agent'] : ['coordinated', 'crew coordinator'];
    }
    default:
      return EVENT_KIND[e.name] === 'crew' ? ['emulated', 'crew coordinator'] : ['emulated', 'fired by the host'];
  }
}

export function describe(e: Json): string {
  const d = e.data ?? {};
  switch (e.name) {
    case 'on_session_start':
      return `${e.agent}: session opened`;
    case 'on_session_end':
      return `${e.agent}: session closed (${d.reason ?? 'closed'})`;
    case 'before_turn':
      return `${e.agent} ← ${short(d.input, 100)}`;
    case 'before_response':
      return `${e.agent} answers: ${short(d.response, 100)}`;
    case 'after_turn':
      return `${e.agent}: turn ended`;
    case 'before_tool_call':
      return `${e.agent} calls ${e.tool}${e.mcp ? ` (mcp ${e.mcp})` : ''} ${short(d.args, 90)}`;
    case 'after_tool_call': {
      const found = searchResults(e);
      if (found) return `${found.length} source${found.length === 1 ? '' : 's'}: ${found.map((r) => hostOf(r.url)).join(', ')}`;
      return `${e.tool} → ${short(d.result, 100)}`;
    }
    case 'before_message':
      return `${e.from} → ${e.to}: ${short(d.message?.content, 90)}`;
    case 'after_message':
      return `${e.from} → ${e.to}: ${short(d.reply?.content, 90)}`;
    case 'on_crew_start':
      return 'crew run started';
    case 'on_crew_end':
      return `crew run ended: ${d.status ?? ''}${d.decision ? ` · ${d.decision}` : ''}`;
    case 'on_round_end':
      return `round ${d.round} ended · ${(d.positions ?? []).length} positions`;
    case 'before_vote':
      return `vote (${d.method}): ${(d.options ?? []).join(', ')}`;
    default:
      return short(d, 100);
  }
}

/** The sources a web search tool returned, if this event is one's result. */
export function searchResults(e: Json): { title: string; url: string }[] | undefined {
  if (e.name !== 'after_tool_call' || !['search_web', 'web_search'].includes(e.tool)) return undefined;
  try {
    const result = JSON.parse(String(e.data?.result ?? '')) as Json;
    return Array.isArray(result.results) ? (result.results as { title: string; url: string }[]) : undefined;
  } catch {
    return undefined;
  }
}
