import type { Check, Json, Model, StarterView } from './types.ts';
import { checkAnswer } from '../lib/check-answer.ts';
import { needsNewSession, pageLocale, starterTurn } from '../lib/catalogue.ts';
import { $, P, S } from './state.ts';
import { esc } from './utils.ts';
import { renderMap } from './capability-map.ts';
import { canRun, renderChatHead, renderDiag, renderEditor, renderEmpty, renderStatus, renderTabs, renderToolbar } from './chrome.ts';
import { addSys, addUser, thinking } from './chat.ts';
import { renderTrace } from './trace.ts';
import { onEvent } from './events.ts';
import { autosize, toast } from './wiring.ts';
import { attachments, sentMedia, takeAttachments } from './media.ts';

export const API = '/api/playground';

/* ===================================================================== api */

export async function api(path: string, init: RequestInit = {}): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${API}${path}`, { ...init, headers: { 'content-type': 'application/json', ...(init.headers ?? {}) } });
  let body: Json = {};
  try {
    body = (await res.json()) as Json;
  } catch {
    // Not JSON (a proxy error page): the status says enough.
  }
  return { status: res.status, body };
}

/** The visitor's language, so the runner shows localised catalogue strings (titles, starter prompts) in it. */
const locale = typeof navigator === 'undefined' ? undefined : pageLocale(navigator.language);

export const runBody = () => ({ files: S.files, entry: P().main, harness: S.harness, ...(S.model ? { model: S.model } : {}), ...(locale ? { locale } : {}) });
export const sessionKey = () => JSON.stringify(runBody());

export async function refreshStatus(): Promise<void> {
  try {
    const { status, body } = await api('/status');
    if (status !== 200) throw new Error(String(status));
    S.status = body;
    S.reachable = true;
    // The runner is back after being away: check the files it could not check then.
    if (!S.check && !S.checking) scheduleCheck(0);
    if (S.models.length === 0) {
      S.models = body.models as Model[];
      renderToolbar();
    }
  } catch {
    S.reachable = false;
  }
  renderStatus();
}

let checkTimer: number | undefined;
export function scheduleCheck(delay = 350): void {
  clearTimeout(checkTimer);
  S.checking = true;
  renderDiag();
  checkTimer = window.setTimeout(() => void runCheck(), delay);
}

export async function runCheck(): Promise<void> {
  const seq = ++S.checkSeq;
  try {
    const { status, body } = await api('/check', { method: 'POST', body: JSON.stringify(runBody()) });
    if (seq !== S.checkSeq) return;
    const answer = checkAnswer<Check>(status, body);
    if (answer.kind === 'check') S.check = answer.check;
    else if (answer.kind === 'request') S.check = { ok: false, stage: 'invalid', problems: [{ file: P().main, code: 'request', pointer: '', message: answer.message }], bindings: [], clamped: [] };
    else S.check = undefined;
    // A 502 from the ingress while the runner restarts is the runner being away, not a problem with the files.
    S.reachable = answer.kind !== 'unreachable';
  } catch {
    if (seq !== S.checkSeq) return;
    S.reachable = false;
    S.check = undefined;
  }
  S.checking = false;
  renderStatus();
  renderTabs();
  renderEditor(true);
  renderDiag();
  renderMap();
  renderChatHead();
}

/* ===================================================================== sessions */

export function resetChat(): void {
  S.events = [];
  S.tools.clear();
  S.run = undefined;
  S.tokens = 0;
  S.sessionUsd = 0;
  thinking(undefined);
  $('log').innerHTML = '';
  renderEmpty();
  renderTrace();
  renderStatus();
}

export async function closeSession(): Promise<void> {
  const session = S.session;
  S.session = undefined;
  if (session) await api(`/sessions/${session.id}`, { method: 'DELETE' }).catch(() => {});
}

export function newSession(silent = false): void {
  void closeSession();
  resetChat();
  renderChatHead();
  if (!silent) toast('New session');
}

export async function ensureSession(): Promise<boolean> {
  const key = sessionKey();
  if (S.session && S.session.key === key) return true;
  if (S.session) {
    await closeSession();
    addSys('The file, harness or model changed, so this is a new session.');
  }
  const { status, body } = await api('/sessions', { method: 'POST', body: sessionKey() });
  if (status === 201) {
    S.session = { id: body.id, key, check: body as Check, turns: 0 };
    S.t0 = performance.now();
    return true;
  }
  if (status === 422) {
    S.check = body as Check;
    renderTabs();
    renderEditor(true);
    renderDiag();
    renderChatHead();
    addSys('The file could not start a session; see the problems in the config panel.', 'deny');
    return false;
  }
  addSys(esc(body.error ?? `The runner answered ${status}.`), 'deny');
  if (status === 402) void refreshStatus();
  return false;
}

export async function send(raw: string): Promise<void> {
  const text = raw.trim();
  if ((!text && attachments.length === 0) || S.busy || !canRun()) return;
  const files = takeAttachments();
  ($('input') as HTMLTextAreaElement).value = '';
  autosize();
  await turn(text, { text, ...(files.length ? { parts: files.map((f) => ({ type: 'file', media_type: f.type, data: f.data, name: f.name })) } : {}) }, sentMedia(files));
}

/**
 * Send a starter prompt (agent/v1 §3.1.2) as an ordinary user turn: the chat shows its prompt as
 * the visitor's message and the runner runs it, with its params, as `{ starter: id | index }`.
 * Its params apply when a session starts, so after the first turn it opens a new session.
 */
export async function sendStarter(starter: StarterView): Promise<void> {
  if (S.busy || !canRun()) return;
  if (S.session && S.session.key === sessionKey() && needsNewSession(starter, S.session.turns > 0)) {
    await closeSession();
    resetChat();
    addSys('This starter prompt sets the agent\'s params, which apply when a session starts, so this is a new session.');
  }
  await turn(starter.prompt, starterTurn(starter));
}

async function turn(shown: string, body: { text: string; parts?: Json[] } | { starter: string | number }, media = ''): Promise<void> {
  S.busy = true;
  renderChatHead();
  addUser(shown, media);
  thinking('starting a session…');
  try {
    if (!(await ensureSession())) return;
    thinking(P().kind === 'crew' ? 'the crew is starting…' : 'thinking…');
    const res = await fetch(`${API}/sessions/${S.session!.id}/turns`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (res.ok && S.session) S.session.turns++;
    if (!res.ok || !res.body) {
      let message = `The runner answered ${res.status}.`;
      try {
        message = ((await res.json()) as Json).error ?? message;
      } catch {}
      if (res.status === 404 || res.status === 410) S.session = undefined;
      addSys(esc(message), 'deny');
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let event: Json;
        try {
          event = JSON.parse(line) as Json;
        } catch {
          continue;
        }
        if (event.type !== 'ping') onEvent(event);
      }
    }
  } catch (error) {
    addSys(`Lost the connection to the runner: ${esc((error as Error).message)}`, 'deny');
  } finally {
    thinking(undefined);
    S.busy = false;
    renderChatHead();
    void refreshStatus();
  }
}
