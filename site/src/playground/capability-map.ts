import type { Support } from './types.ts';
import { $, H, P, S } from './state.ts';
import { esc } from './utils.ts';
import { CREW_CAPS } from './harnesses.ts';
import { mainDoc, usedParts } from './parse.ts';
import { ioTable } from './io.ts';

export function renderMap(): void {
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
    const how: Record<string, string> = {
      'committee@1': 'on every harness: the coordinator asks each voter in turn',
      'parallel@1': 'on every harness: the coordinator runs the branches at once',
      'hierarchy@1': 'every manager gets one tool per report',
      'review@1': 'on every harness: the coordinator asks the generator, then the critic',
      'loop@1': 'on every harness: the coordinator runs the body until the bar is met',
      'human@1': 'on every harness: the run pauses for your approval',
    };
    const pattern: [Support, string] = doc.pattern === 'orchestrator@1' ? (native ? h.delegate : ['coordinated', 'the lead gets one tool per delegate']) : ['coordinated', how[doc.pattern] ?? 'the coordinator runs it'];
    const needs: Record<string, string> = {};
    if (doc.orchestrator?.mode === 'native') needs.native_subagents = 'orchestrator.mode: native';
    if (doc.committee?.parallel) needs.parallel_sessions = 'committee.parallel';
    if (doc.pattern === 'parallel@1') needs.parallel_sessions = 'parallel@1 runs its branches at once';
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
    ${ioTable()}
    <h4>Parts this ${crew ? "crew's members use" : 'file uses'}</h4>
    <div class="tally"><span class="sup" data-s="native">${tally.native} native</span><span class="sup" data-s="emulated">${tally.emulated} emulated</span><span class="sup" data-s="unsupported">${tally.unsupported} unsupported</span></div>
    <table class="maptable">${rows.filter((r) => r.used).map(row).join('')}</table>
    <details class="unused"><summary>${rows.filter((r) => !r.used).length} more parts this file does not use</summary><table class="maptable">${rows.filter((r) => !r.used).map(row).join('')}</table></details>
    <h4>Run it yourself</h4>
    <pre class="snippet">${esc(snippet(crew))}</pre>`;
}

export function snippet(crew: boolean): string {
  const h = H();
  const model = S.model || S.check?.bindings[0]?.model || 'anthropic/claude-haiku-5.5';
  const adapter = {
    'claude-agent-sdk': `new ClaudeAgentSdkAdapter({\n    model: '${model}',\n    sdkOptions: { env: { ...process.env, ANTHROPIC_BASE_URL: 'https://openrouter.ai/api',\n      ANTHROPIC_AUTH_TOKEN: process.env.OPENROUTER_API_KEY, ANTHROPIC_API_KEY: '' } },\n  })`,
    pi: `new PiAdapter({\n    models: { 'claude-haiku': { model: { provider: 'openrouter', id: '${model}' }, contextWindow: 200_000 } },\n    modelRuntime: async () => {\n      const runtime = await ModelRuntime.create({ modelsPath: null });\n      await runtime.setRuntimeApiKey('openrouter', process.env.OPENROUTER_API_KEY);\n      return runtime;\n    },\n  })`,
    deepagents: `new DeepAgentsAdapter({\n    model: new ChatOpenAI({ model: '${model}', apiKey: process.env.OPENROUTER_API_KEY,\n      configuration: { baseURL: 'https://openrouter.ai/api/v1' } }),\n  })`,
  }[S.harness];
  const fn = crew ? 'createCrew' : 'createAgent';
  return `import { ${fn}, HandlerRegistry } from '@crewcompose/adapter';\nimport { ${h.cls} } from '${h.pkg}';\n\n// on your server: the key never reaches a browser\nconst ${crew ? 'crew' : 'agent'} = await ${fn}('${P().main}', {\n  adapter: ${adapter},\n  handlers, registry,\n});`;
}
