import type { HarnessId } from './types.ts';
import { $, H, P, S } from './state.ts';
import { BREAKERS } from './presets.ts';
import { catalogue, renderChatHead, renderDiag, renderEditor, renderTabs, renderToolbar, syncScroll } from './chrome.ts';
import { renderMap } from './capability-map.ts';
import { renderTrace } from './trace.ts';
import { settleAsk } from './chat.ts';
import { API, newSession, scheduleCheck, send, sendStarter } from './network.ts';
import { parseAll } from './parse.ts';
import { attach, clearAttachments, detach } from './media.ts';

/* ===================================================================== wiring */

export function loadPreset(k: string, keepSession = false): void {
  S.preset = k;
  S.files = structuredClone(S.data.presets[k]!.files);
  S.file = P().main;
  S.tab = 'file';
  S.check = undefined;
  parseAll();
  clearAttachments();
  renderToolbar();
  renderTabs();
  renderEditor();
  renderDiag();
  renderMap();
  renderChatHead();
  if (!keepSession) newSession(true);
  scheduleCheck(0);
}

export function setView(v: string): void {
  document.body.dataset.view = v;
  if (v !== 'chat') document.body.dataset.side = v;
  document.querySelectorAll<HTMLElement>('.viewtabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.view === v || (b.dataset.view === document.body.dataset.side && matchMedia('(min-width: 760px)').matches))));
  const d = $(({ chat: 'dotChat', trace: 'dotTrace', config: 'dotConfig' } as Record<string, string>)[v]!);
  delete d.dataset.on;
  d.textContent = '';
  if (v === 'trace') $('trace').scrollTop = $('trace').scrollHeight;
}

export function autosize(): void {
  const i = $('input') as HTMLTextAreaElement;
  i.style.height = 'auto';
  i.style.height = `${Math.min(i.scrollHeight, 128)}px`;
}

let toastTimer: number | undefined;
export function toast(message: string): void {
  const t = $('toast');
  t.textContent = message;
  t.dataset.on = '';
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => delete t.dataset.on, 2200);
}

/** The attach button, the file picker, and dropping files on the chat. */
function wireAttachments(): void {
  const picker = $('fileInput') as HTMLInputElement;
  const add = async (files: Iterable<File>) => {
    const refused = await attach(files);
    if (refused.length) toast(refused.join(' · '));
  };
  $('attachBtn').addEventListener('click', () => picker.click());
  picker.addEventListener('change', () => {
    void add([...(picker.files ?? [])]);
    picker.value = '';
  });
  const chat = document.querySelector('.panel.chat') as HTMLElement;
  chat.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types.includes('Files') || ($('attachBtn') as HTMLButtonElement).disabled) return;
    e.preventDefault();
    chat.dataset.drop = '';
  });
  chat.addEventListener('dragleave', (e) => {
    if (!chat.contains(e.relatedTarget as Node | null)) delete chat.dataset.drop;
  });
  chat.addEventListener('drop', (e) => {
    delete chat.dataset.drop;
    if (!e.dataTransfer?.files.length) return;
    e.preventDefault();
    if (($('attachBtn') as HTMLButtonElement).disabled) return toast('Crews take text only in the playground');
    void add([...e.dataTransfer.files]);
  });
}

export function wire(): void {
  const src = $('src') as HTMLTextAreaElement;
  src.addEventListener('input', () => {
    S.files[S.file] = src.value;
    parseAll();
    renderEditor(true);
    scheduleCheck();
  });
  src.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      src.setRangeText('  ', src.selectionStart, src.selectionEnd, 'end');
      src.dispatchEvent(new Event('input'));
    }
  });
  src.addEventListener('scroll', syncScroll);

  document.addEventListener('click', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('button, li[data-line], .ev');
    if (!t) return;
    const d = t.dataset;
    if (d.preset) {
      if (d.preset !== S.preset) loadPreset(d.preset);
      return;
    }
    if (d.harness) {
      if (d.harness === S.harness) return;
      S.harness = d.harness as HarnessId;
      renderToolbar();
      renderMap();
      newSession(true);
      scheduleCheck(0);
      toast(`Harness: ${H().name}. New session.`);
      return;
    }
    if (d.file) {
      S.file = d.file;
      S.tab = 'file';
      renderTabs();
      renderEditor();
      return;
    }
    if (d.map) {
      S.tab = 'map';
      renderTabs();
      renderMap();
      return;
    }
    if (d.break !== undefined) {
      const kind = P().kind === 'agent' ? 'agent' : S.preset;
      const main = P().main;
      S.file = main;
      S.tab = 'file';
      const before = S.files[main]!;
      const after = BREAKERS[kind]![Number(d.break)]![1](before);
      if (after === before) return toast('Already applied');
      S.files[main] = after;
      parseAll();
      renderTabs();
      renderEditor();
      scheduleCheck(0);
      toast(`Edited ${main}`);
      return;
    }
    if (d.restore) {
      loadPreset(S.preset, true);
      toast('Example restored');
      return;
    }
    if (t.matches('li[data-line]')) {
      S.file = d.file!;
      S.tab = 'file';
      renderTabs();
      renderEditor();
      const line = Number(d.line);
      const lines = src.value.split('\n');
      const pos = lines.slice(0, line - 1).join('\n').length + (line > 1 ? 1 : 0);
      src.focus();
      src.setSelectionRange(pos, pos + (lines[line - 1] ?? '').length);
      src.scrollTop = Math.max(0, (line - 5) * 20);
      syncScroll();
      return;
    }
    if (d.suggest) return void send(d.suggest);
    if (d.starter !== undefined) {
      const starter = catalogue()?.starterPrompts.find((s) => s.index === Number(d.starter));
      if (starter) void sendStarter(starter);
      return;
    }
    if (d.detach !== undefined) return detach(Number(d.detach));
    if (d.approve) return void settleAsk(d.approve, true);
    if (d.decline) return void settleAsk(d.decline, false);
    if (d.filter) {
      S.filter = d.filter;
      renderTrace();
      return;
    }
    if (d.view) return setView(d.view);
    if (t.classList.contains('ev')) t.toggleAttribute('data-open');
  });

  $('modelSel').addEventListener('change', (e) => {
    S.model = (e.target as HTMLSelectElement).value;
    newSession(true);
    scheduleCheck(0);
    toast(`Model: ${S.model || "each agent's model.prefer"}`);
  });
  $('resetBtn').addEventListener('click', () => newSession());
  $('clearTrace').addEventListener('click', () => {
    S.events = [];
    renderTrace();
  });
  $('sendBtn').addEventListener('click', () => void send(($('input') as HTMLTextAreaElement).value));
  $('input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void send(($('input') as HTMLTextAreaElement).value);
    }
  });
  $('input').addEventListener('input', autosize);
  wireAttachments();
  $('themeBtn').addEventListener('click', () => {
    const root = document.documentElement;
    const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
    root.dataset.theme = next;
    try {
      localStorage.setItem('starlight-theme', next);
    } catch {}
  });
  window.addEventListener('pagehide', () => {
    if (S.session) navigator.sendBeacon?.(`${API}/sessions/${S.session.id}/close`);
  });
}
