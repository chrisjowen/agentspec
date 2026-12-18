import type { Json, RunView } from './types.ts';
import { $, S } from './state.ts';
import { esc } from './utils.ts';
import { mainDoc } from './parse.ts';
import { scrollLog, thinkingEl } from './chat.ts';

/* ---------------- crew run card */

const MCOLORS = ['var(--m1)', 'var(--m2)', 'var(--m3)', 'var(--m4)', 'var(--m5)'];

export function memberColor(name: string, members: string[]): string {
  if (name === 'user' || name === 'coordinator') return 'var(--g4)';
  const i = members.indexOf(name);
  return MCOLORS[(i < 0 ? 0 : i) % MCOLORS.length]!;
}

export function runCard(): RunView {
  const doc = mainDoc() ?? {};
  const members = Object.keys(doc.members ?? {});
  const el = document.createElement('div');
  el.className = 'run';
  const roster = members.map((n) => `<span class="mchip" data-m="${esc(n)}" style="color:${memberColor(n, members)}"><i style="background:${memberColor(n, members)}"></i><span style="color:var(--g2)">${esc(n)}</span></span>`).join('');
  el.innerHTML = `<div class="run-head"><b>${esc(doc.name ?? 'crew')} · ${esc(doc.pattern ?? '')}</b><div class="roster">${roster}</div><span class="grow"></span><span class="counter"></span></div><div class="cmsgs"></div>`;
  $('log').appendChild(el);
  if (thinkingEl) $('log').appendChild(thinkingEl);
  scrollLog();
  const max = S.check?.clamped.length ? undefined : doc.limits?.max_messages;
  const view: RunView = {
    body: el.querySelector('.cmsgs') as HTMLElement,
    members,
    round: undefined,
    voting: false,
    sealed: new Map(),
    messages: 0,
    counter: () => {
      (el.querySelector('.counter') as HTMLElement).textContent = `${view.messages}${max ? `/${max}` : ''} messages`;
    },
    active: (member) => el.querySelectorAll<HTMLElement>('.mchip').forEach((c) => c.toggleAttribute('data-active', c.dataset.m === member)),
  };
  view.counter();
  return view;
}

export function crewMessage(run: RunView, from: string, to: string, content: string, opts: { tag?: string; denied?: boolean; round?: number } = {}): HTMLElement {
  const color = memberColor(from, run.members);
  const el = document.createElement('div');
  el.className = 'cmsg';
  if (opts.denied) el.dataset.denied = '';
  el.innerHTML = `<span class="bar" style="background:${color}"></span><div><div class="route"><b style="color:${color}">${esc(from)}</b><span>→</span><b style="color:${memberColor(to, run.members)}">${esc(to)}</b>${opts.tag ? `<span>· ${esc(opts.tag)}</span>` : ''}</div><div class="txt">${esc(content)}</div></div>`;
  run.body.appendChild(el);
  const txt = el.querySelector('.txt') as HTMLElement;
  if (txt.scrollHeight > txt.clientHeight + 4) {
    txt.insertAdjacentHTML('afterend', '<button class="more">Show all</button>');
    el.querySelector('.more')!.addEventListener('click', (ev) => {
      ev.stopPropagation();
      txt.toggleAttribute('data-open');
      (ev.target as HTMLElement).textContent = txt.hasAttribute('data-open') ? 'Show less' : 'Show all';
    });
  }
  scrollLog();
  return el;
}

/** The committee's chair, if the crew has one. */
export function chairOf(): string | undefined {
  const members = (mainDoc()?.members ?? {}) as Json;
  return Object.keys(members).find((n) => members[n]?.role === 'chair');
}

export function divider(run: RunView, title: string, pill?: string): void {
  run.body.insertAdjacentHTML('beforeend', `<div class="round"><div class="round-title">${esc(title)}${pill ? `<span class="pill">${esc(pill)}</span>` : ''}</div></div>`);
}
