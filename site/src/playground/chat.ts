import type { Json, ToolView } from './types.ts';
import { $, P, S } from './state.ts';
import { esc, hostOf, short } from './utils.ts';
import { badge } from './trace.ts';
import { api } from './network.ts';
import { avatarHtml } from './chrome.ts';

/* ===================================================================== chat */

export function scrollLog(): void {
  const l = $('log');
  l.scrollTop = l.scrollHeight;
}

/** The visitor's message; `media` is the HTML for the files sent with it. */
export function addUser(text: string, media = ''): void {
  $('log').querySelector('.empty')?.remove();
  $('log').insertAdjacentHTML('beforeend', `<div class="msg user"><div class="bubble">${text ? esc(text) : ''}${media}</div></div>`);
  scrollLog();
}

export function addSys(html: string, kind?: string): void {
  $('log').insertAdjacentHTML('beforeend', `<div class="sys"${kind ? ` data-kind="${kind}"` : ''}>${html}</div>`);
  scrollLog();
}

export function addBot(html: string, byline: string, status = 'ok', color = P().color): void {
  thinking(undefined);
  const el = document.createElement('div');
  el.className = 'msg bot';
  el.dataset.status = status;
  const avatar = avatarHtml();
  el.innerHTML = `<span class="avatar" style="background:${avatar.startsWith('<img') ? 'transparent' : color}">${avatar}</span><div class="bubble"><div class="content">${html}</div>${byline ? `<div class="byline">${byline}</div>` : ''}</div>`;
  $('log').appendChild(el);
  scrollLog();
  badge('dotChat');
}

export let thinkingEl: HTMLElement | undefined;
export function thinking(text: string | undefined): void {
  if (!text) {
    thinkingEl?.remove();
    thinkingEl = undefined;
    return;
  }
  if (!thinkingEl) {
    thinkingEl = document.createElement('div');
    thinkingEl.className = 'thinking';
  }
  thinkingEl.textContent = text;
  $('log').appendChild(thinkingEl);
  scrollLog();
}

export function toolLine(parent: HTMLElement, who: string | undefined, tool: string, args: unknown): ToolView {
  const el = document.createElement('div');
  el.className = 'toolline';
  el.innerHTML = `<span>ƒ</span>${who ? `<span>${esc(who)}</span>` : ''}<span class="tn">${esc(tool)}</span><span>${esc(short(args, 120))}</span><span class="st" style="color:var(--g4)">running…</span>`;
  parent.appendChild(el);
  if (thinkingEl && parent === $('log')) $('log').appendChild(thinkingEl);
  scrollLog();
  return {
    done: (text, color) => {
      const s = el.querySelector('.st') as HTMLElement;
      s.textContent = text;
      s.style.color = color ?? 'var(--native)';
    },
    sources: (results) => {
      const safe = results.filter((r) => /^https?:\/\//.test(r.url));
      if (!safe.length) return;
      el.insertAdjacentHTML('beforeend', `<ol class="sources">${safe.map((r) => `<li><a href="${esc(r.url)}" target="_blank" rel="noopener noreferrer nofollow">${esc(short(r.title, 90))}</a> <span>${esc(hostOf(r.url))}</span></li>`).join('')}</ol>`);
      scrollLog();
    },
  };
}

export function askCard(e: Json): void {
  const el = document.createElement('div');
  el.className = 'approval';
  el.dataset.ask = e.id;
  const reason = (e.reasons ?? []).join('; ') || 'a guard asked';
  el.innerHTML = `<div class="q">Approve ${esc(e.tool ?? e.name)}?</div><div class="why">Guard <code>${esc((e.handlers ?? []).join(', '))}</code> returned <b>ask</b> for ${esc(e.agent)}: ${esc(reason)}. The call waits for you.</div><div class="args">${esc(e.tool ?? e.name)}(${esc(short(e.data?.args ?? e.data, 400))})</div><div class="acts"><button class="btn" data-primary data-approve="${e.id}">Approve</button><button class="btn" data-danger data-decline="${e.id}">Decline</button></div><div class="result"></div>`;
  $('log').appendChild(el);
  if (thinkingEl) $('log').appendChild(thinkingEl);
  scrollLog();
  badge('dotChat');
}

export async function settleAsk(id: string, approve: boolean): Promise<void> {
  const session = S.session;
  if (!session) return;
  const card = $('log').querySelector(`.approval[data-ask="${id}"]`) as HTMLElement | null;
  const entry = S.events.find((e) => e.ask?.id === id);
  if (entry?.ask) entry.ask.done = true;
  document.querySelector(`.ev[data-id="${entry?.id}"] .inline-acts`)?.remove();
  if (card) card.dataset.done = '';
  const { status } = await api(`/sessions/${session.id}/approvals/${id}`, { method: 'POST', body: JSON.stringify({ approve }) });
  const result = status === 200 ? (approve ? '<span style="color:var(--native)">Approved by you</span>' : '<span style="color:var(--unsupported)">Declined by you</span>') : '<span style="color:var(--g4)">No longer waiting (it timed out and was declined)</span>';
  if (card) (card.querySelector('.result') as HTMLElement).innerHTML = result;
  const d = $('dotChat');
  delete d.dataset.on;
  d.textContent = '';
}
