import type { Json } from './types.ts';
import { $, H, P, S } from './state.ts';
import { esc, short, usd } from './utils.ts';
import { renderStatus } from './chrome.ts';
import { mainDoc } from './parse.ts';
import { markdown } from './render-text.ts';
import { describe, EVENT_KIND, searchResults, trace, viaOf } from './trace.ts';
import { addBot, addSys, askCard, thinking, toolLine } from './chat.ts';
import { chairOf, crewMessage, divider, memberColor, runCard } from './crew-run.ts';
import { addUi } from './ui-render.ts';

/** The last ui@1 tree's fallback, so a reply whose text is only that fallback is not shown twice. */
let shownFallback: string | undefined;
import { replyMedia } from './media.ts';

/* ---------------- one streamed event */

export function onEvent(e: Json): void {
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
    case 'ui':
      trace({ kind: 'ext', name: 'ui', what: `${e.member ?? e.agent}: a ${String(e.payload?.component ?? 'component')} tree from ${e.library}`, verdict: 'allow', data: e });
      shownFallback = e.fallback;
      addUi(e);
      break;
    case 'reply':
      onReply(e, crew);
      shownFallback = undefined;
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
    // A declared output (agent/v1 §5.4) shows as the typed value under the text; returned files as media.
    const typed = e.output !== undefined ? `<details class="typed-output" open><summary>output</summary><pre>${esc(JSON.stringify(e.output, null, 2))}</pre></details>` : '';
    const media = replyMedia(e.parts);
    if (e.text !== shownFallback || typed || media) addBot(`${e.text || !media ? markdown(e.text || '(no text)') : ''}${media}${typed}`, `${byline}<span>${usd(S.sessionUsd)} so far</span>`);
    if (e.uiWithheld) addSys(`An after_ui guard withheld the UI; the reply is its text fallback: ${esc(e.uiWithheld)}`, 'deny');
    if (e.ended) addSys('An after_turn guard ended the session. Start a new one to keep going.', 'deny');
  } else if (e.status === 'invalid') {
    const errors = (e.errors ?? []).map((x: string) => `<li>${esc(x)}</li>`).join('');
    addBot(`<p><b>Answer invalid</b> (output-invalid): it never matched the declared output, so nothing of it was delivered.</p>${errors ? `<ul>${errors}</ul>` : ''}`, '', 'withheld');
  } else if (e.event === 'io') {
    const refused = e.status === 'refused';
    addBot(`<p><b>${refused ? 'Turn refused' : 'Response withheld'}</b> by the runtime: ${refused ? "a file is outside this agent's <code>io.input</code>, so the harness never saw the turn" : "the response had a part outside this agent's <code>io.output</code>"}.</p><p>${esc(e.reason ?? '')}</p>`, '', refused ? 'denied' : 'withheld');
  } else {
    addBot(`<p><b>${e.status === 'withheld' ? 'Response withheld' : 'Turn denied'}</b> by a ${e.status === 'withheld' ? 'before_response' : 'before_turn'} guard: ${esc(e.reason ?? '')}</p>`, '', e.status);
  }
}
