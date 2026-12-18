import type { Catalogue, HarnessId, Problem } from './types.ts';
import { catalogueOf, iconSrc } from '../lib/catalogue.ts';
import { $, H, P, S } from './state.ts';
import { esc, usd } from './utils.ts';
import { HARNESSES } from './harnesses.ts';
import { BREAKERS, PRESETS } from './presets.ts';
import { hlLine } from './render-text.ts';
import { mainDoc } from './parse.ts';
import { renderAttachments } from './media.ts';
import { renderIo } from './io.ts';

/* ===================================================================== rendering: chrome */

export function renderStatus(): void {
  const badge = $('liveBadge');
  const notice = $('notice');
  const st = S.status;
  let state = 'live';
  let label = 'Live';
  let message = '';
  if (!S.reachable) {
    state = 'down';
    label = 'Offline';
    message = "Can't reach the playground runner right now. You can still edit the files; runs and checks come back when it does.";
  } else if (st && !st.configured) {
    state = 'down';
    label = 'Checks only';
    message = 'Live runs are not set up on this server: files are checked, but nothing runs.';
  } else if (st && !st.live) {
    state = 'closed';
    label = 'Paused for today';
    message = `The playground has spent today's budget (${usd(st.capUsd, 2)}), so runs are paused. They start again at 00:00 UTC. You can still edit and check files.`;
  }
  badge.dataset.state = st || !S.reachable ? state : 'checking';
  badge.textContent = st || !S.reachable ? label : 'Connecting…';
  notice.hidden = !message;
  notice.textContent = message;
  if (st) {
    const pct = Math.min(100, (st.spentUsd / st.capUsd) * 100);
    ($('dayMeter').querySelector('i') as HTMLElement).style.width = `${pct}%`;
    $('dayMeter').toggleAttribute('data-hot', pct > 70);
    $('dayText').textContent = `${usd(st.spentUsd, 2)} of ${usd(st.capUsd, 0)} cap`;
  }
  $('sessionText').textContent = usd(S.sessionUsd);
}

export const canRun = () => S.reachable && !!S.status?.live && !!S.check?.ok && !S.checking;

export function renderToolbar(): void {
  $('presetSeg').innerHTML = Object.entries(PRESETS)
    .map(([k, p]) => {
      const name = (S.data.presets[k]!.files[p.main]!.match(/\nname: (\S+)/) ?? [])[1] ?? '';
      return `<button aria-pressed="${k === S.preset}" data-preset="${k}">${esc(p.label)} <small>${esc(name)}</small></button>`;
    })
    .join('');
  $('harnessSeg').innerHTML = (Object.keys(HARNESSES) as HarnessId[]).map((k) => `<button aria-pressed="${k === S.harness}" data-harness="${k}">${HARNESSES[k].name}</button>`).join('');
  const claude = S.harness === 'claude-agent-sdk';
  ($('modelSel') as HTMLSelectElement).innerHTML = [
    `<option value=""${S.model === '' ? ' selected' : ''}>Follow each agent's model.prefer (default)</option>`,
    ...S.models.map((m) => `<option value="${esc(m.id)}"${m.id === S.model ? ' selected' : ''}>${esc(m.label)} · ${esc(m.id)} · $${m.input}/$${m.output} per 1M${claude && !m.claude ? ' · refused on the Claude Agent SDK' : ''}</option>`),
  ].join('');
}

export function problemsFor(file: string): Problem[] {
  return (S.check?.problems ?? []).filter((p) => p.file === file);
}

export function renderTabs(): void {
  const tabs = Object.keys(S.files)
    .map((f) => {
      const n = problemsFor(f).length;
      return `<button role="tab" aria-selected="${S.tab === 'file' && S.file === f}" data-file="${esc(f)}">${esc(f)}${n ? `<span class="err" title="${n} problem(s)"></span>` : ''}</button>`;
    })
    .join('');
  $('ftabs').innerHTML = `${tabs}<span class="sep"></span><button role="tab" class="maptab" aria-selected="${S.tab === 'map'}" data-map="1">Harness map</button>`;
  ($('ftabs').closest('.panel') as HTMLElement).dataset.tab = S.tab;
}

export function renderEditor(keepValue = false): void {
  const text = S.files[S.file] ?? '';
  const md = !/\.ya?ml$/.test(S.file);
  const policy = /\.(rego|cedar)$/.test(S.file);
  const ta = $('src') as HTMLTextAreaElement;
  if (!keepValue) ta.value = text;
  const problems = problemsFor(S.file);
  const errLines = new Set(problems.filter((p) => S.check?.stage === 'invalid').map((p) => p.line));
  const warnLines = new Set(problems.filter((p) => S.check?.stage !== 'invalid').map((p) => p.line));
  const lines = text.split('\n');
  const mark = (i: number) => (errLines.has(i + 1) ? ' data-err' : warnLines.has(i + 1) ? ' data-warn' : '');
  $('hl').innerHTML = lines.map((l, i) => `<span class="ln"${mark(i)}>${hlLine(l, md, policy) || ' '}</span>`).join('');
  $('gutter').innerHTML = lines.map((_, i) => `<div${mark(i)}>${i + 1}</div>`).join('');
  syncScroll();
}

export function renderDiag(): void {
  const c = S.check;
  const kind = P().kind === 'crew' ? 'crew/v1' : 'agent/v1';
  let head: string;
  let items = '';
  if (S.checking && !c) head = '<span style="color:var(--g4)">Checking…</span>';
  else if (!c) head = `<span class="bad">Not checked</span><span class="grow"></span><span style="color:var(--g4)">${S.reachable ? '' : 'the runner is unreachable'}</span>`;
  else if (c.ok) {
    const files = Object.keys(S.parsed).length;
    head = `<span class="ok"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M5 12l5 5 9-11"/></svg>Valid ${kind}</span><span class="grow"></span><span style="color:var(--g4)">${S.checking ? 'checking…' : `${files} file${files === 1 ? '' : 's'} checked by the reference validator · loads on ${esc(H().name)}`}</span>`;
  } else {
    const what = { invalid: 'validation error', sandbox: 'not allowed in the playground', harness: `refused by ${H().name}` }[c.stage ?? 'invalid'];
    const n = c.problems.length;
    head = `<span class="bad">${n} ${what}${c.stage === 'invalid' && n !== 1 ? 's' : ''}</span><span class="grow"></span><span style="color:var(--g4)">${S.checking ? 'checking…' : 'Fix to run'}</span>`;
    const sev = c.stage === 'invalid' ? 'error' : c.stage === 'sandbox' ? 'sandbox' : 'harness';
    items = c.problems
      .map((d) => `<li data-sev="${sev}" data-file="${esc(d.file)}" data-line="${d.line ?? 1}"><span class="code-tag">${esc(d.code)}</span><span class="msg">${esc(d.message)}</span><span class="where">${esc(d.file)}${d.line ? `:${d.line}` : ''}${d.pointer ? ` · ${esc(d.pointer)}` : ''}</span></li>`)
      .join('');
  }
  const clamped = c?.ok && c.clamped.length ? `<div class="clamped">Crew limits lowered for the playground: ${esc(c.clamped.join(', '))}.</div>` : '';
  const breakers = (BREAKERS[P().kind === 'agent' ? 'agent' : S.preset] ?? []).map(([l], i) => `<button class="chip" data-break="${i}">${esc(l)}</button>`).join('');
  $('diag').innerHTML = `<div class="diag-head">${head}</div>${items ? `<ul>${items}</ul>` : ''}${clamped}<div class="breakers"><span>Try breaking it:</span>${breakers}<button class="chip" data-restore="1">Restore example</button></div>`;
}

/**
 * The catalogue metadata of the file being edited: the runner's view once it has checked the
 * files, else the page's own reading of the entry file (so the title shows while it is away).
 */
export function catalogue(): Catalogue | undefined {
  return S.check?.catalogue ?? catalogueOf(mainDoc(), P().main, navigator.language);
}

/** The avatar's contents: the agent's icon when it has one the page can show, else the preset's initials. */
export function avatarHtml(): string {
  const src = iconSrc(catalogue()?.icon, S.files);
  return src ? `<img src="${esc(src)}" alt="">` : esc(P().avatar);
}

/** Maturity and tags, after the title. */
function badges(c: Catalogue | undefined): string {
  if (!c) return '';
  const maturity = c.maturity ? `<span class="maturity" data-maturity="${esc(c.maturity)}">${esc(c.maturity)}</span>` : '';
  return `${maturity}${c.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}`;
}

export function renderChatHead(): void {
  const p = P();
  const doc = mainDoc();
  const c = catalogue();
  const name = c?.title ?? doc?.name ?? '(invalid file)';
  const avatar = $('chatAvatar') as HTMLElement;
  avatar.innerHTML = avatarHtml();
  avatar.style.background = avatar.querySelector('img') ? 'transparent' : p.color;
  $('chatTitle').innerHTML = `${esc(name + (p.kind === 'crew' ? ' · crew' : ''))}${badges(c)}`;
  $('chatTitle').title = c && c.title !== c.name ? `${c.title} (${c.name})` : name;
  const bindings = S.check?.bindings ?? [];
  const models = [...new Set(bindings.map((b) => b.model))];
  $('chatOn').textContent = `on ${H().name}${models.length === 1 ? ` · ${models[0]}` : models.length > 1 ? ` · ${models.length} models` : ''}`;
  ($('input') as HTMLTextAreaElement).placeholder = `Message ${name}…`;
  const hint = $('hint');
  let blocked = '';
  if (!S.reachable) blocked = "The runner is unreachable, so nothing can run right now.";
  else if (S.status && !S.status.configured) blocked = 'Live runs are not set up on this server.';
  else if (S.status && !S.status.live) blocked = "Today's budget is spent; runs start again at 00:00 UTC.";
  else if (S.check && !S.check.ok) blocked = S.check.stage === 'invalid' ? 'The file has validation errors. Fix them to start a session.' : S.check.stage === 'sandbox' ? 'The file uses something the playground does not run. Remove it to start a session.' : `${H().name} refuses this file at load time. Switch harness or model, or change the file.`;
  if (blocked) {
    hint.dataset.blocked = '';
    hint.textContent = blocked;
  } else {
    delete hint.dataset.blocked;
    hint.innerHTML = `<span>Enter to send · Shift+Enter for a new line</span><span>Runs for real: replies, tool calls and costs are live</span>`;
  }
  ($('sendBtn') as HTMLButtonElement).disabled = !canRun() || S.busy;
  ($('input') as HTMLTextAreaElement).disabled = !canRun() && !S.busy;
  renderStarters(c);
  renderIo();
  renderAttachments();
}

/** The file's starter prompts, as one-click chips above the message box. */
function renderStarters(c: Catalogue | undefined): void {
  const el = $('starters');
  const starters = canRun() ? (c?.starterPrompts ?? []) : [];
  el.hidden = starters.length === 0;
  el.innerHTML = starters.length
    ? `<span>Starter prompts</span>${starters.map((s) => `<button class="chip" data-starter="${s.index}" title="${esc(s.prompt)}"${S.busy ? ' disabled' : ''}>${esc(s.label)}</button>`).join('')}`
    : '';
}

export function syncScroll(): void {
  const ta = $('src') as HTMLTextAreaElement;
  $('hl').scrollTop = ta.scrollTop;
  $('hl').scrollLeft = ta.scrollLeft;
  $('gutter').scrollTop = ta.scrollTop;
}

export function renderEmpty(): void {
  const log = $('log');
  if (log.children.length && !log.querySelector('.empty')) return;
  const p = P();
  const c = catalogue();
  const title = c?.title ?? mainDoc()?.name;
  log.innerHTML = `<div class="empty"><h3>${esc(title ?? 'Fix the file to start')}</h3>${badges(c) ? `<div class="badges">${badges(c)}</div>` : ''}<p>${esc(p.blurb)}</p><div class="suggest">${p.suggestions.map(([q, w]) => `<button data-suggest="${esc(q)}">${esc(q)}<small>${esc(w)}</small></button>`).join('')}</div></div>`;
}
