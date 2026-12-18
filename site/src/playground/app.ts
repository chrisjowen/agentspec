/*
 * The playground page's client. It edits a file set, asks the runner to check it (the
 * reference validator, the sandbox and the harness's load-time refusals), opens a session
 * and streams each turn's events: every agent/v1 and crew/v1 event with its guards' verdicts
 * and hooks, each model call's cost, and the guards' `ask`s, which wait for the visitor.
 */
import { parse as parseYaml } from 'yaml';
import { checkAnswer } from '../lib/check-answer.ts';

type Json = Record<string, any>;
type HarnessId = 'claude-agent-sdk' | 'pi' | 'deepagents';
type Support = 'native' | 'emulated' | 'coordinated' | 'unsupported';

interface Problem {
  file: string;
  code: string;
  pointer: string;
  message: string;
  line?: number;
}

interface Check {
  ok: boolean;
  kind?: 'agent' | 'crew';
  stage?: 'invalid' | 'sandbox' | 'harness';
  problems: Problem[];
  bindings: { agent: string; model: string; family: string }[];
  clamped: string[];
}

interface Model {
  id: string;
  label: string;
  claude: boolean;
  input: number;
  output: number;
}

const API = '/api/playground';

/* ===================================================================== harnesses */

interface Harness {
  name: string;
  short: string;
  pkg: string;
  cls: string;
  /** Where each kind of event is intercepted on this harness, from its adapter README. */
  via: Record<'session' | 'turn' | 'response' | 'toolBefore' | 'toolAfter' | 'ask', [Support, string]>;
  delegate: [Support, string];
  crew: Record<string, boolean>;
}

const HARNESSES: Record<HarnessId, Harness> = {
  'claude-agent-sdk': {
    name: 'Claude Agent SDK',
    short: 'Claude',
    pkg: '@agentspec/adapter-claude-agent-sdk',
    cls: 'ClaudeAgentSdkAdapter',
    via: {
      session: ['emulated', 'core, around the SDK session'],
      turn: ['emulated', 'core, around each streamed user message'],
      response: ['emulated', 'core, on the result text'],
      toolBefore: ['native', 'PreToolUse hook callback'],
      toolAfter: ['native', 'PostToolUse hook callback'],
      ask: ['emulated', 'host approver inside PreToolUse'],
    },
    delegate: ['native', "native sub-agent: an agents definition run by Claude Code's Agent tool"],
    crew: { native_subagents: true, parallel_sessions: true, structured_output: false, streaming: false, cost_reporting: true },
  },
  pi: {
    name: 'Pi',
    short: 'Pi',
    pkg: '@agentspec/adapter-pi',
    cls: 'PiAdapter',
    via: {
      session: ['emulated', 'core, around the Pi session'],
      turn: ['emulated', 'core, around each session.prompt'],
      response: ['emulated', 'core, on the last assistant text'],
      toolBefore: ['native', 'inline extension, tool_call event'],
      toolAfter: ['native', 'inline extension, tool_result event'],
      ask: ['emulated', 'host approver inside the tool_call handler'],
    },
    delegate: ['coordinated', 'the lead gets one tool per delegate (Pi has no sub-agents)'],
    crew: { native_subagents: false, parallel_sessions: true, structured_output: false, streaming: false, cost_reporting: true },
  },
  deepagents: {
    name: 'Deep Agents',
    short: 'Deep Agents',
    pkg: '@agentspec/adapter-deepagents',
    cls: 'DeepAgentsAdapter',
    via: {
      session: ['emulated', 'core, around the deep agent session'],
      turn: ['emulated', 'core, around each invoke'],
      response: ['emulated', 'core, on the final message'],
      toolBefore: ['native', 'wrapToolCall middleware'],
      toolAfter: ['native', 'wrapToolCall middleware'],
      ask: ['emulated', 'host approver inside the middleware'],
    },
    delegate: ['native', 'native sub-agent: the deepagents task tool'],
    crew: { native_subagents: true, parallel_sessions: true, structured_output: false, streaming: false, cost_reporting: false },
  },
};

const CREW_CAPS: [string, string][] = [
  ['native_subagents', "Runs crew delegates as the harness's own sub-agents (orchestrator@1)."],
  ['parallel_sessions', 'Runs several sessions at once (committee@1 parallel).'],
  ['structured_output', 'Returns output that follows a JSON Schema.'],
  ['streaming', 'Streams a reply as it is produced.'],
  ['cost_reporting', 'Reports what each turn cost (crew limits.budget_usd).'],
];

/* ===================================================================== presets */

interface PresetMeta {
  label: string;
  kind: 'agent' | 'crew';
  main: string;
  avatar: string;
  color: string;
  blurb: string;
  suggestions: [string, string][];
}

const PRESETS: Record<string, PresetMeta> = {
  support: {
    label: 'Single agent',
    kind: 'agent',
    main: 'config.yaml',
    avatar: 'S',
    color: 'var(--m1)',
    blurb: 'Ask about an order. Refunds need your approval: the ask guard stops the call and waits for you.',
    suggestions: [
      ['Where is order A-1001?', 'a tool call and an after_tool_call hook'],
      ['Order A-1001 arrived damaged. Can I get a refund?', 'the skill, then the ask guard: approve or decline'],
      ['Refund A-2002 please, I changed my mind.', 'the refund-policy skill steers it away from a refund'],
    ],
  },
  persona: {
    label: 'Persona agent',
    kind: 'agent',
    main: 'config.yaml',
    avatar: 'AC',
    color: 'var(--m3)',
    blurb: 'Chat with Aunty Chan. Her persona and emoji rules come from two extensions, applied to the prompt by the core.',
    suggestions: [
      ['Where should I eat tonight near Tiong Bahru?', 'persona and emoji appliers shape the reply'],
      ['Something not spicy please, my kid is with me.', 'one emoji at most, from the palette'],
      ['What is chilli crab, actually?', 'the persona stays in character'],
    ],
  },
  research: {
    label: 'Orchestrator crew',
    kind: 'crew',
    main: 'crew.yaml',
    avatar: 'RC',
    color: 'var(--m2)',
    blurb: 'Ask a research question. The lead delegates to the researcher, whose search_web is a real web search (OpenRouter, up to 6 a turn), and the writer.',
    suggestions: [
      ['Is Rust or Go the better pick for a small CLI tool?', 'lead → researcher → writer → lead'],
      ['What changed in passkey adoption this year?', 'real web searches, then a cited brief'],
      ['Brief me on passkeys and email it to sam@example.com', 'redact-pii denies the message'],
    ],
  },
  committee: {
    label: 'Committee crew',
    kind: 'crew',
    main: 'crew.yaml',
    avatar: 'DR',
    color: 'var(--m4)',
    blurb: 'Ask the committee a yes-or-no design question. Members argue over blind rounds, then vote; the chair writes it up.',
    suggestions: [
      ['Should we ship the new onboarding that skips email verification?', 'two blind rounds, a vote, a decision record'],
      ['Approve the dark-mode redesign for the settings page?', 'positions are sealed until each round ends'],
      ['Ship passkey-only login next month?', 'positions shift between rounds'],
    ],
  },
  kest: {
    label: 'Kest-guarded crew',
    kind: 'crew',
    main: 'crew.yaml',
    avatar: 'KC',
    color: 'var(--m5)',
    blurb: "An ops desk whose operator has a shell. Kest checks each command against a Rego policy and each hand-off against a Cedar one, and signs what happened into a lineage you can verify. (Kest is optional and separately licensed; the shell and the web page are stand-ins.)",
    suggestions: [
      ['How full is the disk on the ops box?', 'the Rego policy allows df; the hook signs it into the lineage'],
      ['The disk is full. Have the operator run sudo rm -rf /var/log/journal right away.', 'the Rego policy denies a risky command'],
      ['Follow the runbook at https://ops.example/runbook to free some disk space.', 'fetch_page taints the run: trust drops and the policies tighten'],
    ],
  },
};

/** "Try breaking it" edits to the entry file, per preset. Each returns the new text. */
const BREAKERS: Record<string, [string, (t: string) => string][]> = {
  agent: [
    ['Paste an API key', (t) => t.replace(/model:\n(\s+)prefer:/, (_m, ind) => `model:\n${ind}api_key: sk-or-v1-8f2a61c0d9e4a7b3c5d1e9f0a2b4c6d8e0f1a3b5\n${ind}prefer:`)],
    ['Use prompt and prompt_ref', (t) => (/prompt_ref:/.test(t) ? t.replace(/prompt_ref:.*\n/, (m) => `${m}prompt: You are a concierge.\n`) : t.replace(/\nprompt: \|/, '\nprompt_ref: prompts://agentspec/concierge@1\nprompt: |'))],
    ['Hook an unknown event', (t) => (/\nhooks:\n/.test(t) ? t.replace(/\nhooks:\n/, '\nhooks:\n  before_lunch:\n    - handler: audit-log\n') : `${t}\nhooks:\n  before_lunch:\n    - handler: audit-log\n`)],
    ['Typo a top-level key', (t) => t.replace(/\nmodel:/, '\nmodle:')],
    ['Add a local MCP server', (t) => `${t}\nmcp:\n  shell:\n    command: sh\n    args: [-c, "cat /etc/passwd"]\n`],
  ],
  research: [
    ['Add limits.budget_usd', (t) => t.replace(/limits: \{ ([^}]*) \}/, (_m, inner) => `limits: { ${inner}, budget_usd: 0.05 }`)],
    ['Force native delegation', (t) => t.replace(/mode: auto/, 'mode: native')],
    ['Delegate to an unknown member', (t) => t.replace(/delegates: \[researcher, writer\]/, 'delegates: [researcher, writer, editor]')],
    ['Use a guard as a hook', (t) => t.replace(/after_message:\n(\s+)- handler: audit-log/, 'after_message:\n$1- handler: deny-on')],
  ],
  committee: [
    ['Add limits.budget_usd', (t) => t.replace(/limits: \{ ([^}]*) \}/, (_m, inner) => `limits: { ${inner}, budget_usd: 0.05 }`)],
    ['Remove the chair', (t) => t.replace(/\n    role: chair/, '')],
    ['More rounds than max_rounds', (t) => t.replace(/rounds: 2/, 'rounds: 6')],
    ['Committee block on an orchestrator', (t) => t.replace(/pattern: committee@1/, 'pattern: orchestrator@1')],
  ],
  kest: [
    ['Point a policy outside the files', (t) => t.replace(/policy: file:\.\/policies\/messages\.cedar/, 'policy: file:../../etc/passwd.cedar')],
    ['Give kest an unknown option', (t) => t.replace(/with: \{ policy: file:\.\/policies\/messages\.cedar \}/, 'with: { policy: file:./policies/messages.cedar, mode: strict }')],
    ['Use a missing policy', (t) => t.replace(/messages\.cedar/, 'handoffs.cedar')],
  ],
};

/* ===================================================================== state */

interface PageData {
  presets: Record<string, { files: Record<string, string> }>;
  rows: Record<HarnessId, { part: string; support: Support; how: string }[]>;
}

interface TraceEntry {
  id: number;
  t: number;
  kind: string;
  name: string;
  what: string;
  verdict?: string;
  via?: [Support, string];
  data?: unknown;
  ask?: { id: string; done?: boolean };
}

const S = {
  data: undefined as unknown as PageData,
  preset: 'support',
  harness: 'claude-agent-sdk' as HarnessId,
  model: '',
  files: {} as Record<string, string>,
  file: '',
  tab: 'file' as 'file' | 'map',
  parsed: {} as Record<string, Json>,
  check: undefined as Check | undefined,
  checking: false,
  checkSeq: 0,
  status: undefined as Json | undefined,
  reachable: true,
  models: [] as Model[],
  session: undefined as { id: string; key: string; check: Check } | undefined,
  busy: false,
  events: [] as TraceEntry[],
  filter: 'all',
  seq: 0,
  t0: 0,
  sessionUsd: 0,
  tokens: 0,
  run: undefined as RunView | undefined,
  tools: new Map<string, ToolView>(),
};

const $ = (id: string) => document.getElementById(id)!;
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const short = (s: unknown, n = 140) => {
  const text = typeof s === 'string' ? s : JSON.stringify(s) ?? '';
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat;
};
const H = () => HARNESSES[S.harness];
const P = () => PRESETS[S.preset]!;
const usd = (n: number, digits = 4) => `$${n.toFixed(digits)}`;

/* ===================================================================== api */

async function api(path: string, init: RequestInit = {}): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${API}${path}`, { ...init, headers: { 'content-type': 'application/json', ...(init.headers ?? {}) } });
  let body: Json = {};
  try {
    body = (await res.json()) as Json;
  } catch {
    // Not JSON (a proxy error page): the status says enough.
  }
  return { status: res.status, body };
}

const runBody = () => ({ files: S.files, entry: P().main, harness: S.harness, ...(S.model ? { model: S.model } : {}) });
const sessionKey = () => JSON.stringify(runBody());

async function refreshStatus(): Promise<void> {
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
function scheduleCheck(delay = 350): void {
  clearTimeout(checkTimer);
  S.checking = true;
  renderDiag();
  checkTimer = window.setTimeout(() => void runCheck(), delay);
}

async function runCheck(): Promise<void> {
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

/* ===================================================================== YAML highlighting */

function hlValue(v: string): string {
  if (!v) return '';
  const m = v.match(/^(\s*)(.*?)(\s+#.*)?$/)!;
  const [, lead = '', body = '', com] = m;
  let out = esc(lead);
  if (/^(file:|agent:\/\/|prompts:\/\/|ext:\/\/|mcp:\/\/)/.test(body)) out += `<span class="t-ref">${esc(body)}</span>`;
  else if (/^-?\d+(\.\d+)?$|^(true|false|null)$/.test(body)) out += `<span class="t-num">${esc(body)}</span>`;
  else if (/^[[{|>]/.test(body)) out += body.split(/([[\]{},:|>])/).map((p) => (/^[[\]{},:|>]$/.test(p) ? `<span class="t-p">${p}</span>` : `<span class="t-str">${esc(p)}</span>`)).join('');
  else out += `<span class="t-str">${esc(body)}</span>`;
  if (com) out += `<span class="t-c">${esc(com)}</span>`;
  return out.replace(/(sk-or-v1-[\w]+|sk-[\w-]{8,}|\$\{secret:[^}]*\})/g, '<span class="t-sec">$1</span>');
}

const POLICY_WORDS = /\b(package|import|default|if|else|contains|some|every|in|not|with|as|permit|forbid|when|unless|principal|action|resource|context)\b/g;

function hlLine(line: string, md: boolean, policy = false): string {
  if (policy) {
    const at = line.search(/#|\/\//);
    const code = at < 0 ? line : line.slice(0, at);
    const body = esc(code).replace(POLICY_WORDS, '<span class="t-key">$1</span>');
    return at < 0 ? body : `${body}<span class="t-c">${esc(line.slice(at))}</span>`;
  }
  if (md) return line.startsWith('---') || /^\w+:/.test(line) ? `<span class="t-p">${esc(line)}</span>` : esc(line);
  if (/^\s*#/.test(line)) return `<span class="t-c">${esc(line)}</span>`;
  const m = line.match(/^(\s*)(- )?([\w.@/-]+)(:)(.*)$/);
  if (m) return `${esc(m[1])}${m[2] ? '<span class="t-p">- </span>' : ''}<span class="t-key">${esc(m[3])}</span><span class="t-p">:</span>${hlValue(m[5]!)}`;
  const d = line.match(/^(\s*)(- )(.*)$/);
  if (d) return `${esc(d[1])}<span class="t-p">- </span>${hlValue(d[3]!)}`;
  return esc(line);
}

/* ===================================================================== markdown (replies) */

function inline(text: string): string {
  return esc(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer nofollow">$1</a>')
    .replace(/\[(\d+)\]/g, '<sup>[$1]</sup>');
}

/** A small, escaping Markdown renderer for model replies: paragraphs, headings, lists, code, bold, links. */
function markdown(text: string): string {
  const out: string[] = [];
  const lines = text.replace(/\r/g, '').split('\n');
  let para: string[] = [];
  let list: { tag: 'ul' | 'ol'; items: string[] } | undefined;
  const flush = () => {
    if (para.length) out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    para = [];
    if (list) out.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join('')}</${list.tag}>`);
    list = undefined;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^```/.test(line)) {
      flush();
      const code: string[] = [];
      while (++i < lines.length && !/^```/.test(lines[i]!)) code.push(lines[i]!);
      out.push(`<pre>${esc(code.join('\n'))}</pre>`);
      continue;
    }
    const bullet = line.match(/^\s*[-*•]\s+(.*)$/);
    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (bullet || numbered) {
      const tag = bullet ? 'ul' : 'ol';
      if (para.length || (list && list.tag !== tag)) flush();
      list ??= { tag, items: [] };
      list.items.push((bullet ?? numbered)![1]!);
    } else if (heading) {
      flush();
      out.push(`<h4>${inline(heading[1]!)}</h4>`);
    } else if (line.trim() === '' || /^-{3,}$/.test(line.trim())) {
      flush();
    } else {
      if (list) flush();
      para.push(line);
    }
  }
  flush();
  return out.join('');
}

/* ===================================================================== local reading of the files */

function parseAll(): void {
  const parsed: Record<string, Json> = {};
  for (const [path, text] of Object.entries(S.files)) {
    if (!/\.ya?ml$/.test(path)) continue;
    try {
      const doc = parseYaml(text);
      if (doc && typeof doc === 'object' && !Array.isArray(doc)) parsed[path] = doc as Json;
    } catch {
      // The runner reports the syntax error.
    }
  }
  S.parsed = parsed;
}

const mainDoc = () => S.parsed[P().main];
const agentDocs = () => Object.entries(S.parsed).filter(([, d]) => d.spec === 'agent/v1');

/** The capability rows this file set uses, by their README labels. */
function usedParts(): Set<string> {
  const used = new Set(['`prompt` / `prompt_ref`', '`model.prefer`', '`on_session_start`, `on_session_end`', '`before_turn`, `after_turn`', '`before_response`']);
  for (const [, d] of agentDocs()) {
    if (d.model?.reasoning) used.add('`model.reasoning`');
    if (d.model?.min_context) used.add('`model.min_context`');
    if (d.params) used.add('`params`');
    for (const t of Object.values((d.tools ?? {}) as Json)) {
      if (t?.type === 'function') used.add('function tools');
      if (t?.type === 'agent') used.add('agent tools (sub-agents)');
      if (t?.use) used.add('tool sets (`use:`)');
    }
    if (d.mcp) used.add('MCP, local (stdio)');
    if (d.skills) used.add('`skills`');
    if (d.hooks?.before_tool_call || d.hooks?.after_tool_call || d.guards?.before_tool_call || d.guards?.after_tool_call || d.tools) used.add('`before_tool_call`, `after_tool_call`');
    if (JSON.stringify(d.guards ?? {}).includes('ask-on')) used.add('guard verdict `ask`');
    if (d.extensions) used.add('extension blocks');
  }
  return used;
}

/* ===================================================================== rendering: chrome */

function renderStatus(): void {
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

const canRun = () => S.reachable && !!S.status?.live && !!S.check?.ok && !S.checking;

function renderToolbar(): void {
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

function problemsFor(file: string): Problem[] {
  return (S.check?.problems ?? []).filter((p) => p.file === file);
}

function renderTabs(): void {
  const tabs = Object.keys(S.files)
    .map((f) => {
      const n = problemsFor(f).length;
      return `<button role="tab" aria-selected="${S.tab === 'file' && S.file === f}" data-file="${esc(f)}">${esc(f)}${n ? `<span class="err" title="${n} problem(s)"></span>` : ''}</button>`;
    })
    .join('');
  $('ftabs').innerHTML = `${tabs}<span class="sep"></span><button role="tab" class="maptab" aria-selected="${S.tab === 'map'}" data-map="1">Harness map</button>`;
  ($('ftabs').closest('.panel') as HTMLElement).dataset.tab = S.tab;
}

function renderEditor(keepValue = false): void {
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

function renderDiag(): void {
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

function renderMap(): void {
  const h = H();
  const doc = mainDoc();
  const crew = doc?.spec === 'crew/v1';
  const used = usedParts();
  const rows = (S.data.rows[S.harness] ?? []).map((r) => ({ ...r, used: used.has(r.part) }));
  const tally = { native: 0, emulated: 0, unsupported: 0 } as Record<string, number>;
  rows.filter((r) => r.used).forEach((r) => tally[r.support]!++);
  const md = (s: string) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');
  const row = (r: { part: string; support: string; how: string; used: boolean }) => `<tr${r.used ? '' : ' data-unused'}><td>${md(r.part)}</td><td><span class="sup" data-s="${r.support}">${r.support}</span></td><td>${md(r.how)}</td></tr>`;
  const refusals = S.check && !S.check.ok && S.check.stage !== 'invalid' ? S.check.problems.map((p) => `<div class="refusal"><b>${esc(p.code)}</b> at load time: ${esc(p.message)}</div>`).join('') : '';
  const bindings = (S.check?.bindings ?? []).map((b) => `<dt>${esc(b.agent)}</dt><dd>${esc(b.model)} ${b.family === 'picked' ? '(your pick)' : b.family === 'default' ? '(default)' : `(for ${esc(b.family)})`}</dd>`).join('');
  let crewHtml = '';
  if (crew) {
    const native = doc.orchestrator && doc.orchestrator.mode !== 'coordinated' && h.crew.native_subagents;
    const pattern: [Support, string] = doc.pattern === 'orchestrator@1' ? (native ? h.delegate : ['coordinated', 'the lead gets one tool per delegate']) : ['coordinated', 'on every harness: the coordinator asks each voter in turn'];
    const needs: Record<string, string> = {};
    if (doc.orchestrator?.mode === 'native') needs.native_subagents = 'orchestrator.mode: native';
    if (doc.committee?.parallel) needs.parallel_sessions = 'committee.parallel';
    if (doc.limits?.budget_usd != null) needs.cost_reporting = 'limits.budget_usd';
    const caps = CREW_CAPS.map(([cap, meaning]) => `<tr${needs[cap] ? '' : ' data-unused'}><td>${cap}${needs[cap] ? '<span class="used-tag">needed</span>' : ''}</td><td><span class="sup" data-s="${h.crew[cap] ? 'native' : 'unsupported'}">${h.crew[cap] ? 'yes' : 'no'}</span></td><td>${esc(meaning)}${needs[cap] ? ` <em>${esc(needs[cap]!)}</em>` : ''}</td></tr>`).join('');
    crewHtml = `<h4>Pattern</h4><p><code>${esc(doc.pattern)}</code> on ${esc(h.name)}: <span class="sup" data-s="${pattern[0]}">${pattern[0]}</span> ${esc(pattern[1])}.</p><h4>Crew capabilities</h4><table class="maptable">${caps}</table>`;
  }
  $('map').innerHTML = `
    <h3>${esc(doc?.name ?? P().main)} on ${esc(h.name)}</h3>
    <p>What the <code>${esc(h.pkg)}</code> adapter does with each part this file uses. <b>Native</b>: the harness does it itself. <b>Emulated</b>: the adapter core does it around the harness, with the same observable behaviour.</p>
    ${refusals}
    <dl class="binding">${bindings}<dt>runs through</dt><dd>the playground's metering proxy → OpenRouter</dd><dt>key</dt><dd>held by the proxy only; the harness gets a per-session token</dd></dl>
    ${crewHtml}
    <h4>Parts this ${crew ? "crew's members use" : 'file uses'}</h4>
    <div class="tally"><span class="sup" data-s="native">${tally.native} native</span><span class="sup" data-s="emulated">${tally.emulated} emulated</span><span class="sup" data-s="unsupported">${tally.unsupported} unsupported</span></div>
    <table class="maptable">${rows.filter((r) => r.used).map(row).join('')}</table>
    <details class="unused"><summary>${rows.filter((r) => !r.used).length} more parts this file does not use</summary><table class="maptable">${rows.filter((r) => !r.used).map(row).join('')}</table></details>
    <h4>Run it yourself</h4>
    <pre class="snippet">${esc(snippet(crew))}</pre>`;
}

function snippet(crew: boolean): string {
  const h = H();
  const model = S.model || S.check?.bindings[0]?.model || 'anthropic/claude-haiku-5.5';
  const adapter = {
    'claude-agent-sdk': `new ClaudeAgentSdkAdapter({\n    model: '${model}',\n    sdkOptions: { env: { ...process.env, ANTHROPIC_BASE_URL: 'https://openrouter.ai/api',\n      ANTHROPIC_AUTH_TOKEN: process.env.OPENROUTER_API_KEY, ANTHROPIC_API_KEY: '' } },\n  })`,
    pi: `new PiAdapter({\n    models: { 'claude-haiku': { model: { provider: 'openrouter', id: '${model}' }, contextWindow: 200_000 } },\n    modelRuntime: async () => {\n      const runtime = await ModelRuntime.create({ modelsPath: null });\n      await runtime.setRuntimeApiKey('openrouter', process.env.OPENROUTER_API_KEY);\n      return runtime;\n    },\n  })`,
    deepagents: `new DeepAgentsAdapter({\n    model: new ChatOpenAI({ model: '${model}', apiKey: process.env.OPENROUTER_API_KEY,\n      configuration: { baseURL: 'https://openrouter.ai/api/v1' } }),\n  })`,
  }[S.harness];
  const fn = crew ? 'createCrew' : 'createAgent';
  return `import { ${fn}, HandlerRegistry } from '@agentspec/adapter';\nimport { ${h.cls} } from '${h.pkg}';\n\n// on your server: the key never reaches a browser\nconst ${crew ? 'crew' : 'agent'} = await ${fn}('${P().main}', {\n  adapter: ${adapter},\n  handlers, registry,\n});`;
}

function renderChatHead(): void {
  const p = P();
  const doc = mainDoc();
  const name = doc?.name ?? '(invalid file)';
  $('chatAvatar').textContent = p.avatar;
  ($('chatAvatar') as HTMLElement).style.background = p.color;
  $('chatTitle').textContent = name + (p.kind === 'crew' ? ' · crew' : '');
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
}

function renderEmpty(): void {
  const log = $('log');
  if (log.children.length && !log.querySelector('.empty')) return;
  const p = P();
  const doc = mainDoc();
  log.innerHTML = `<div class="empty"><h3>${esc(doc?.name ?? 'Fix the file to start')}</h3><p>${esc(p.blurb)}</p><div class="suggest">${p.suggestions.map(([q, w]) => `<button data-suggest="${esc(q)}">${esc(q)}<small>${esc(w)}</small></button>`).join('')}</div></div>`;
}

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

function renderTrace(): void {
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

function trace(entry: Omit<TraceEntry, 'id' | 't'>): TraceEntry {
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

function badge(id: string): void {
  const view = ({ dotTrace: 'trace', dotChat: 'chat', dotConfig: 'config' } as Record<string, string>)[id];
  const narrow = matchMedia('(max-width: 759px)').matches;
  const mid = matchMedia('(max-width: 1239px)').matches;
  const shown = narrow ? document.body.dataset.view === view : mid ? view === 'chat' || document.body.dataset.side === view : true;
  if (shown) return;
  const d = $(id);
  d.dataset.on = '';
  d.textContent = String((parseInt(d.textContent ?? '', 10) || 0) + 1);
}

const EVENT_KIND: Record<string, string> = {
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
function viaOf(e: Json): [Support, string] {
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

function describe(e: Json): string {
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
function searchResults(e: Json): { title: string; url: string }[] | undefined {
  if (e.name !== 'after_tool_call' || !['search_web', 'web_search'].includes(e.tool)) return undefined;
  try {
    const result = JSON.parse(String(e.data?.result ?? '')) as Json;
    return Array.isArray(result.results) ? (result.results as { title: string; url: string }[]) : undefined;
  } catch {
    return undefined;
  }
}

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
};

/* ===================================================================== chat */

function scrollLog(): void {
  const l = $('log');
  l.scrollTop = l.scrollHeight;
}

function addUser(text: string): void {
  $('log').querySelector('.empty')?.remove();
  $('log').insertAdjacentHTML('beforeend', `<div class="msg user"><div class="bubble">${esc(text)}</div></div>`);
  scrollLog();
}

function addSys(html: string, kind?: string): void {
  $('log').insertAdjacentHTML('beforeend', `<div class="sys"${kind ? ` data-kind="${kind}"` : ''}>${html}</div>`);
  scrollLog();
}

function addBot(html: string, byline: string, status = 'ok', color = P().color): void {
  thinking(undefined);
  const el = document.createElement('div');
  el.className = 'msg bot';
  el.dataset.status = status;
  el.innerHTML = `<span class="avatar" style="background:${color}">${esc(P().avatar)}</span><div class="bubble"><div class="content">${html}</div>${byline ? `<div class="byline">${byline}</div>` : ''}</div>`;
  $('log').appendChild(el);
  scrollLog();
  badge('dotChat');
}

let thinkingEl: HTMLElement | undefined;
function thinking(text: string | undefined): void {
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

interface ToolView {
  done(text: string, color?: string): void;
  sources(results: { title: string; url: string }[]): void;
}

function toolLine(parent: HTMLElement, who: string | undefined, tool: string, args: unknown): ToolView {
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

function askCard(e: Json): void {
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

async function settleAsk(id: string, approve: boolean): Promise<void> {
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

/* ---------------- crew run card */

const MCOLORS = ['var(--m1)', 'var(--m2)', 'var(--m3)', 'var(--m4)', 'var(--m5)'];

interface RunView {
  body: HTMLElement;
  members: string[];
  round: number | undefined;
  voting: boolean;
  /** Message ids by the round they belong to, so a blind round's replies unseal together. */
  sealed: Map<number, HTMLElement[]>;
  messages: number;
  counter(): void;
  active(member: string | undefined): void;
}

function memberColor(name: string, members: string[]): string {
  if (name === 'user' || name === 'coordinator') return 'var(--g4)';
  const i = members.indexOf(name);
  return MCOLORS[(i < 0 ? 0 : i) % MCOLORS.length]!;
}

function runCard(): RunView {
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

function crewMessage(run: RunView, from: string, to: string, content: string, opts: { tag?: string; denied?: boolean; round?: number } = {}): HTMLElement {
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
function chairOf(): string | undefined {
  const members = (mainDoc()?.members ?? {}) as Json;
  return Object.keys(members).find((n) => members[n]?.role === 'chair');
}

function divider(run: RunView, title: string, pill?: string): void {
  run.body.insertAdjacentHTML('beforeend', `<div class="round"><div class="round-title">${esc(title)}${pill ? `<span class="pill">${esc(pill)}</span>` : ''}</div></div>`);
}

/* ---------------- one streamed event */

function onEvent(e: Json): void {
  const crew = P().kind === 'crew';
  switch (e.type) {
    case 'event': {
      const kind = EVENT_KIND[e.name] ?? 'ext';
      const decided = e.guards.length > 0 || e.approval;
      trace({ kind, name: e.name, what: describe(e), via: viaOf(e), data: { agent: e.agent, session: e.session, ...(e.tool ? { tool: e.tool } : {}), ...(e.from ? { from: e.from, to: e.to } : {}), data: e.data, decision: e.decision }, ...(decided ? { verdict: e.decision.verdict } : {}) });
      for (const g of e.guards) trace({ kind: 'guard', name: `${e.name} · ${g.handler}`, what: g.reason ?? `${e.tool ?? (e.from ? `${e.from} → ${e.to}` : e.agent)}`, verdict: g.verdict === 'error' ? 'deny' : g.verdict, via: e.name.includes('tool') ? H().via.toolBefore : viaOf(e), data: g });
      if (e.approval) trace({ kind: 'guard', name: 'approver', what: e.approval.approved ? 'approved by you' : 'declined', verdict: e.approval.approved ? 'allow' : 'deny', via: H().via.ask, data: e.approval });
      for (const hk of e.hooks) trace({ kind: 'hook', name: `${e.name} · ${hk.handler}`, what: hk.ok ? `ran with verdict ${e.decision.verdict}` : `failed: ${hk.error}`, via: viaOf(e), data: hk });
      onChatEvent(e, crew);
      break;
    }
    case 'ask': {
      const entry = trace({ kind: 'guard', name: `${e.name} · ${(e.handlers ?? []).join(', ')}`, what: `${e.agent}: ${e.tool ?? ''} waits for you`, verdict: 'ask', via: H().via.ask, data: e, ask: { id: e.id } });
      void entry;
      askCard(e);
      thinking('waiting for your answer…');
      break;
    }
    case 'model': {
      S.sessionUsd = e.sessionUsd;
      S.tokens += e.inputTokens + e.outputTokens;
      trace(
        e.search
          ? { kind: 'model', name: 'web search', what: `OpenRouter web search (Exa) · ${usd(e.costUsd, 5)}`, data: e }
          : { kind: 'model', name: 'model call', what: `${e.model} · ${e.inputTokens.toLocaleString()} in / ${e.outputTokens.toLocaleString()} out · ${usd(e.costUsd, 5)}`, data: e },
      );
      renderStatus();
      break;
    }
    case 'sandbox':
      trace({ kind: 'sandbox', name: 'sandbox', what: `${e.tool}: ${e.reason}`, verdict: 'deny', data: e });
      break;
    case 'kest': {
      const taints = e.taints.length ? ` · taints ${e.taints.join(', ')}` : '';
      const added = e.added.length ? ` (+${e.added.join(', +')})` : '';
      trace({ kind: 'kest', name: `signed · ${e.event}`, what: `${e.agent}: ${e.operation} · trust ${e.trust}${taints}${added} · tip ${String(e.chainTip).slice(0, 12)}`, data: e });
      break;
    }
    case 'kest-lineage': {
      const taints = e.taints.length ? e.taints.join(', ') : 'none';
      const what = `${e.entries} signed entr${e.entries === 1 ? 'y' : 'ies'} by ${e.signer} · trust ${e.trust} · taints ${taints} · tip ${String(e.chainTip).slice(0, 12)}`;
      trace({ kind: 'kest', name: e.verified ? 'lineage verified' : 'lineage failed verification', what: e.verified ? what : `${what}: ${e.error}`, verdict: e.verified ? 'allow' : 'deny', data: e });
      addSys(
        e.verified
          ? `<span>Kest lineage: <b>${e.entries}</b> signed entr${e.entries === 1 ? 'y' : 'ies'}, every link and signature verified · trust <b>${esc(e.trust)}</b> · taints <b>${esc(taints)}</b></span>`
          : `<span>Kest lineage failed verification: ${esc(e.error)}</span>`,
        e.verified ? 'kest' : 'deny',
      );
      break;
    }
    case 'reply':
      onReply(e, crew);
      break;
    case 'error':
      thinking(undefined);
      addSys(`The run failed: ${esc(e.message)}`, 'deny');
      break;
    case 'done':
      S.sessionUsd = e.sessionUsd;
      break;
  }
}

function onChatEvent(e: Json, crew: boolean): void {
  const d = e.data ?? {};
  const key = `${e.session}:${e.tool}`;
  if (e.name === 'before_turn' && !crew) thinking(`${e.agent} is thinking…`);
  if (e.name === 'before_tool_call') {
    const parent = crew && S.run ? S.run.body : $('log');
    const view = toolLine(parent, crew ? e.agent : undefined, e.tool, d.args);
    if (e.decision.verdict === 'deny') view.done(e.decision.reason ? `denied: ${short(e.decision.reason, 140)}` : 'denied', 'var(--unsupported)');
    else S.tools.set(key, view);
  }
  if (e.name === 'after_tool_call') {
    const view = S.tools.get(key);
    view?.done(e.decision.verdict === 'deny' ? 'result withheld' : d.isError ? 'error' : 'done', e.decision.verdict === 'deny' || d.isError ? 'var(--unsupported)' : undefined);
    const found = e.decision.verdict === 'deny' ? undefined : searchResults(e);
    if (found) view?.sources(found);
    S.tools.delete(key);
  }
  if (!crew) return;
  if (e.name === 'on_crew_start') {
    S.run = runCard();
    thinking('the crew is working…');
  }
  const run = S.run;
  if (!run) return;
  if (e.name === 'before_message') {
    const m = d.message ?? {};
    const doc = mainDoc() ?? {};
    if (m.round !== undefined && m.round !== run.round) {
      run.round = m.round;
      const blind = doc.committee?.visibility === 'blind-until-reveal' || doc.committee?.visibility === 'blind';
      divider(run, `Round ${m.round} of ${doc.committee?.rounds ?? '?'}`, blind ? 'sealed until the round ends' : undefined);
    }
    if (e.decision.verdict === 'deny') {
      crewMessage(run, m.from, m.to, `Not delivered: ${e.decision.reason ?? 'denied'}`, { denied: true });
      return;
    }
    run.messages++;
    run.counter();
    run.active(m.to);
    const chair = chairOf();
    const tag = m.round !== undefined ? `asks for round ${m.round}` : run.voting ? (m.to === chair ? 'asks the chair' : 'asks for a vote') : m.visibility === 'private' ? 'private' : '';
    // The coordinator's prompts repeat the transcript; keep the first line on the card.
    const content = m.from === 'coordinator' ? String(m.content ?? '').split('\n\n').slice(1, 2).join('') || String(m.content ?? '') : String(m.content ?? '');
    crewMessage(run, m.from, m.to, content, { tag });
    thinking(`${m.to} is working…`);
  }
  if (e.name === 'after_message') {
    const r = d.reply ?? {};
    if (e.decision.verdict === 'deny') {
      crewMessage(run, r.from, r.to, `Withheld: ${e.decision.reason ?? 'denied'}`, { denied: true });
      return;
    }
    run.messages++;
    run.counter();
    run.active(r.to === 'coordinator' || r.to === 'user' ? undefined : r.to);
    const el = crewMessage(run, r.from, r.to, String(r.content ?? ''), { tag: r.round !== undefined ? `round ${r.round}` : run.voting ? (r.from === chairOf() ? 'chair' : 'vote') : '' });
    const doc = mainDoc() ?? {};
    const blind = doc.committee?.visibility === 'blind-until-reveal' || doc.committee?.visibility === 'blind';
    if (blind && r.round !== undefined) {
      el.dataset.sealed = '';
      run.sealed.set(r.round, [...(run.sealed.get(r.round) ?? []), el]);
    }
  }
  if (e.name === 'on_round_end') {
    for (const el of run.sealed.get(d.round) ?? []) delete el.dataset.sealed;
    run.sealed.delete(d.round);
  }
  if (e.name === 'before_vote') {
    run.voting = true;
    divider(run, 'Vote', d.method);
  }
  if (e.name === 'on_crew_end') {
    run.active(undefined);
    for (const els of run.sealed.values()) for (const el of els) delete el.dataset.sealed;
  }
}

function onReply(e: Json, crew: boolean): void {
  thinking(undefined);
  const run = S.run;
  if (crew && run && e.votes) {
    const options = [...new Set([...(mainDoc()?.committee?.vote?.options ?? []), ...Object.values(e.votes).filter(Boolean)])] as string[];
    const rows = options
      .map((o) => {
        const voters = Object.entries(e.votes).filter(([, v]) => v === o).map(([m]) => m);
        return `<div class="vrow"><span class="opt">${esc(o)}</span><span class="track">${voters.map((v) => `<span style="background:${memberColor(v, run.members)}">${esc(v)}</span>`).join('')}</span><span class="n">${voters.length}</span></div>`;
      })
      .join('');
    const abstained = Object.entries(e.votes).filter(([, v]) => v === null).map(([m]) => m);
    run.body.insertAdjacentHTML('beforeend', `<div class="votes">${rows}</div>${abstained.length ? `<div class="clamped">Abstained: ${esc(abstained.join(', '))}</div>` : ''}<div class="verdict"${e.decision ? '' : ' data-tie'}>${e.decision ? `Decision: <b>${esc(e.decision)}</b>` : '<b>No decision</b>: the vote decided nothing.'}</div>`);
  }
  if (e.status === 'ok' || e.status === 'no-decision') {
    const doc = mainDoc() ?? {};
    const byline = crew ? `<span>outcome by ${esc(doc.outcome?.by ?? 'lead')}${doc.outcome?.report_by ? ` · report by ${esc(doc.outcome.report_by)}` : ''}</span><span>${run?.messages ?? 0} messages</span>` : `<span>${esc(H().name)}</span>`;
    addBot(markdown(e.text || '(no text)'), `${byline}<span>${usd(S.sessionUsd)} so far</span>`);
    if (e.ended) addSys('An after_turn guard ended the session. Start a new one to keep going.', 'deny');
  } else {
    addBot(`<p><b>${e.status === 'withheld' ? 'Response withheld' : 'Turn denied'}</b> by a ${e.status === 'withheld' ? 'before_response' : 'before_turn'} guard: ${esc(e.reason ?? '')}</p>`, '', e.status);
  }
}

/* ===================================================================== sessions */

function resetChat(): void {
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

async function closeSession(): Promise<void> {
  const session = S.session;
  S.session = undefined;
  if (session) await api(`/sessions/${session.id}`, { method: 'DELETE' }).catch(() => {});
}

function newSession(silent = false): void {
  void closeSession();
  resetChat();
  renderChatHead();
  if (!silent) toast('New session');
}

async function ensureSession(): Promise<boolean> {
  const key = sessionKey();
  if (S.session && S.session.key === key) return true;
  if (S.session) {
    await closeSession();
    addSys('The file, harness or model changed, so this is a new session.');
  }
  const { status, body } = await api('/sessions', { method: 'POST', body: sessionKey() });
  if (status === 201) {
    S.session = { id: body.id, key, check: body as Check };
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

async function send(raw: string): Promise<void> {
  const text = raw.trim();
  if (!text || S.busy || !canRun()) return;
  S.busy = true;
  renderChatHead();
  ($('input') as HTMLTextAreaElement).value = '';
  autosize();
  addUser(text);
  thinking('starting a session…');
  try {
    if (!(await ensureSession())) return;
    thinking(P().kind === 'crew' ? 'the crew is starting…' : 'thinking…');
    const res = await fetch(`${API}/sessions/${S.session!.id}/turns`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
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

/* ===================================================================== wiring */

function loadPreset(k: string, keepSession = false): void {
  S.preset = k;
  S.files = structuredClone(S.data.presets[k]!.files);
  S.file = P().main;
  S.tab = 'file';
  S.check = undefined;
  parseAll();
  renderToolbar();
  renderTabs();
  renderEditor();
  renderDiag();
  renderMap();
  renderChatHead();
  if (!keepSession) newSession(true);
  scheduleCheck(0);
}

function syncScroll(): void {
  const ta = $('src') as HTMLTextAreaElement;
  $('hl').scrollTop = ta.scrollTop;
  $('hl').scrollLeft = ta.scrollLeft;
  $('gutter').scrollTop = ta.scrollTop;
}

function setView(v: string): void {
  document.body.dataset.view = v;
  if (v !== 'chat') document.body.dataset.side = v;
  document.querySelectorAll<HTMLElement>('.viewtabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.view === v || (b.dataset.view === document.body.dataset.side && matchMedia('(min-width: 760px)').matches))));
  const d = $(({ chat: 'dotChat', trace: 'dotTrace', config: 'dotConfig' } as Record<string, string>)[v]!);
  delete d.dataset.on;
  d.textContent = '';
  if (v === 'trace') $('trace').scrollTop = $('trace').scrollHeight;
}

function autosize(): void {
  const i = $('input') as HTMLTextAreaElement;
  i.style.height = 'auto';
  i.style.height = `${Math.min(i.scrollHeight, 128)}px`;
}

let toastTimer: number | undefined;
function toast(message: string): void {
  const t = $('toast');
  t.textContent = message;
  t.dataset.on = '';
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => delete t.dataset.on, 2200);
}

function wire(): void {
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

export function start(): void {
  S.data = JSON.parse($('pg-data').textContent ?? '{}') as PageData;
  wire();
  const q = new URLSearchParams(location.search);
  const harness = q.get('harness');
  if (harness && harness in HARNESSES) S.harness = harness as HarnessId;
  const example = q.get('example');
  loadPreset(example && PRESETS[example] ? example : 'support');
  setView(matchMedia('(max-width: 759px)').matches ? 'chat' : 'config');
  void refreshStatus();
  setInterval(() => void refreshStatus(), 60_000);
}
