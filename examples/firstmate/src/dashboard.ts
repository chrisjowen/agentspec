import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { join, relative } from 'node:path';
import type { InstanceRecord, ResolvedCrewV2, StateStore } from '@crewcompose/adapter';
import type { Answer } from './human.ts';

/** What the dashboard reads: the crew, its store and home, the spend, and the spec files it runs. */
export interface DashboardSource {
  crew: ResolvedCrewV2;
  store: StateStore;
  /** The crew's home: its timeline, asks and answers. */
  home: string;
  /** The agent sessions' trace (JSON Lines). */
  tracePath: string;
  spentUsd(): number;
  capUsd: number;
  spendByKey(): Map<string, number>;
  /** The crew file and the agent files it references, shown on the Specs tab. */
  specFiles: string[];
}

function jsonLines(file: string, keep: (row: Record<string, unknown>) => boolean = () => true, last = 400): Record<string, unknown>[] {
  if (!existsSync(file)) return [];
  const rows: Record<string, unknown>[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      if (keep(row)) rows.push(row);
    } catch {
      // A line still being written.
    }
  }
  return rows.slice(-last);
}

function asks(home: string): Record<string, unknown>[] {
  const dir = join(home, 'asks', 'asks');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const ask = JSON.parse(readFileSync(join(dir, f), 'utf8')) as Record<string, unknown>;
      const answerFile = join(home, 'asks', 'answers', f);
      return { ...ask, file: f.replace(/\.json$/, ''), answer: existsSync(answerFile) ? (JSON.parse(readFileSync(answerFile, 'utf8')) as unknown) : null };
    });
}

function title(record: InstanceRecord): string {
  const input = (record.input ?? {}) as { task?: { title?: string }; title?: string };
  return input.task?.title ?? input.title ?? record.key;
}

function summary(record: InstanceRecord, source: DashboardSource) {
  const workflow = source.crew.workflows[record.workflow];
  const cursor = record.cursor;
  const at = cursor.phase === 'end' ? record.status : cursor.phase === 'gate' ? `gate: ${cursor.gate}` : (workflow?.stages[cursor.stage]?.id ?? '');
  const pr = (record.output as { pr?: string } | undefined)?.pr || (record.bindings.pr as { url?: string } | undefined)?.url || '';
  return { workflow: record.workflow, key: record.key, title: title(record), status: record.status, at, pr, error: record.error ?? '', started: record.startedAt, updated: record.updatedAt, spend: source.spendByKey().get(record.key) ?? record.costUsd };
}

async function state(source: DashboardSource) {
  const records = (await source.store.list()).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const crewEvents = jsonLines(join(source.home, 'logs', 'timeline.jsonl'), (e) => e.key === undefined && e.type !== 'trigger', 30).reverse();
  return {
    crew: { name: source.crew.name, pattern: source.crew.pattern.ref, description: source.crew.description ?? '' },
    spend: source.spentUsd(),
    cap: source.capUsd,
    instances: records.map((r) => summary(r, source)),
    open: asks(source.home).filter((a) => a.answer === null).length,
    crewEvents,
  };
}

async function instance(source: DashboardSource, workflow: string, key: string) {
  const record = await source.store.load(workflow, key);
  if (!record) return null;
  const spec = source.crew.workflows[workflow];
  const events = await source.store.events(workflow, key);
  const ended = new Set(events.filter((e) => e.type === 'stage_end').map((e) => e.stage));
  const skipped = new Set(events.filter((e) => e.type === 'stage_skipped').map((e) => e.stage));
  const current = record.cursor.phase === 'end' ? undefined : spec?.stages[record.cursor.stage]?.id;
  const passage = (spec?.stages ?? []).map((s) => ({
    id: s.id,
    do: `${s.kind}:${s.target}`,
    state: s.id === current ? (record.status === 'waiting' ? 'waiting' : 'current') : ended.has(s.id) ? 'done' : skipped.has(s.id) ? 'skipped' : record.status === 'failed' && !ended.has(s.id) ? 'never' : 'pending',
  }));
  const instanceAsks = asks(source.home).filter((a) => a.workflow === workflow && a.key === key);
  const trace = jsonLines(source.tracePath, (row) => row.key === key, 600);
  return { summary: summary(record, source), record, passage, asks: instanceAsks, events, trace };
}

function specs(source: DashboardSource) {
  const base = source.crew.path ? join(source.crew.path, '..') : '';
  return source.specFiles.filter((f) => existsSync(f)).map((f) => ({ name: base ? relative(base, f) : f, text: readFileSync(f, 'utf8') }));
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) throw new Error('too large');
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** Record a person's answer to an open question, as the human channel reads it. */
function answer(source: DashboardSource, input: unknown): { ok: true } | { ok: false; error: string } {
  const { id, verdict, instructions } = (input ?? {}) as { id?: unknown; verdict?: unknown; instructions?: unknown };
  if (typeof id !== 'string' || !/^[A-Za-z0-9._-]+$/.test(id)) return { ok: false, error: 'bad id' };
  if (verdict !== 'approve' && verdict !== 'fix' && verdict !== 'deny') return { ok: false, error: 'verdict must be approve, fix or deny' };
  if (!existsSync(join(source.home, 'asks', 'asks', `${id}.json`))) return { ok: false, error: 'no such question' };
  const file = join(source.home, 'asks', 'answers', `${id}.json`);
  if (existsSync(file)) return { ok: false, error: 'already answered' };
  const out: Answer = { verdict, via: 'dashboard' };
  if (typeof instructions === 'string' && instructions.trim() !== '') out.instructions = instructions.trim();
  writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
  return { ok: true };
}

/** Serve the dashboard on 127.0.0.1: the page, and the JSON it polls. */
export function serveDashboard(source: DashboardSource, port: number): Promise<Server> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const send = (status: number, value: unknown, type = 'application/json') => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
      res.end(type === 'application/json' ? JSON.stringify(value) : String(value));
    };
    (async () => {
      if (req.method === 'POST' && url.pathname === '/api/answer') {
        const result = answer(source, await body(req));
        return send(result.ok ? 200 : 400, result);
      }
      if (url.pathname === '/api/state') return send(200, await state(source));
      if (url.pathname === '/api/instance') return send(200, await instance(source, url.searchParams.get('workflow') ?? '', url.searchParams.get('key') ?? ''));
      if (url.pathname === '/api/specs') return send(200, specs(source));
      if (url.pathname === '/') return send(200, PAGE, 'text/html; charset=utf-8');
      return send(404, { error: 'not found' });
    })().catch((error: unknown) => send(500, { error: (error as Error).message }));
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

const PAGE = String.raw`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Firstmate crew</title>
<style>
:root{--bg:#f6f5f1;--panel:#fff;--fg:#1c1c1a;--muted:#6d6c66;--line:#e4e2da;--soft:#f0eee8;--accent:#2456a6;--ok:#1f7a4d;--wait:#a35f00;--bad:#b3261e;--mono:ui-monospace,SFMono-Regular,Menlo,monospace}
@media (prefers-color-scheme:dark){:root{--bg:#131312;--panel:#1b1b1a;--fg:#ecebe6;--muted:#9a998f;--line:#2b2b28;--soft:#22221f;--accent:#86aaf0;--ok:#62c48f;--wait:#e3a64c;--bad:#f08a80}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 ui-sans-serif,system-ui,-apple-system,sans-serif}
header{display:flex;align-items:center;gap:16px;padding:10px 16px;border-bottom:1px solid var(--line);background:var(--panel);position:sticky;top:0;z-index:2;flex-wrap:wrap}
header h1{font-size:16px;margin:0}header .sub{color:var(--muted);font-size:12px}.spacer{flex:1}
.meter{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--muted)}.bar{width:120px;height:6px;background:var(--line);border-radius:3px;overflow:hidden}.bar>i{display:block;height:100%;background:var(--accent)}
.layout{display:grid;grid-template-columns:300px 1fr;min-height:calc(100vh - 49px)}
@media (max-width:760px){.layout{grid-template-columns:1fr}.rail{border-right:0;border-bottom:1px solid var(--line);max-height:40vh}}
.rail{border-right:1px solid var(--line);overflow:auto;background:var(--panel)}
.rail h2,.pane h2{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:14px 14px 6px}
.task{display:block;width:100%;text-align:left;background:none;border:0;border-left:3px solid transparent;padding:9px 12px;color:inherit;font:inherit;cursor:pointer}
.task:hover{background:var(--soft)}.task.sel{background:var(--soft);border-left-color:var(--accent)}
.task .t{font-weight:550;display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.task .m{display:flex;gap:6px;align-items:center;font-size:12px;color:var(--muted);margin-top:2px}
.pill{font-size:11px;padding:0 7px;border-radius:999px;border:1px solid currentColor;white-space:nowrap}.done{color:var(--ok)}.running{color:var(--accent)}.waiting{color:var(--wait)}.failed{color:var(--bad)}
.pane{padding:4px 20px 40px;min-width:0}.head{display:flex;gap:12px;align-items:baseline;flex-wrap:wrap;margin:14px 0 4px}.head h3{margin:0;font-size:19px}
.kv{color:var(--muted);font-size:12px}.kv a{color:var(--accent)}
.tabs{display:flex;gap:4px;border-bottom:1px solid var(--line);margin:14px 0}.tabs button{background:none;border:0;border-bottom:2px solid transparent;padding:8px 10px;color:var(--muted);font:inherit;cursor:pointer}.tabs button.on{color:var(--fg);border-bottom-color:var(--accent)}
.passage{display:flex;flex-wrap:wrap;gap:0;margin:8px 0 4px}.step{display:flex;align-items:center;font-size:12px}.step .dot{width:10px;height:10px;border-radius:50%;border:2px solid var(--line);margin-right:5px;background:var(--panel)}
.step.done .dot{background:var(--ok);border-color:var(--ok)}.step.current .dot{border-color:var(--accent);background:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 25%,transparent)}.step.waiting .dot{border-color:var(--wait);background:var(--wait)}.step.skipped,.step.never{opacity:.45}
.step .line{width:22px;height:2px;background:var(--line);margin:0 5px}.step.pending{color:var(--muted)}
.card{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px 14px;margin:10px 0}
.ask{border-left:3px solid var(--wait)}.ask.answered{border-left-color:var(--ok)}.ask q{display:block;font-weight:550;quotes:none;margin-bottom:6px}
.finding{font-size:12px;border-top:1px solid var(--line);padding:6px 0}.finding b{font-family:var(--mono)}
textarea{width:100%;min-height:54px;margin:8px 0;padding:8px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--fg);font:inherit}
.btns{display:flex;gap:8px;flex-wrap:wrap}.btn{border:1px solid var(--line);background:var(--panel);color:var(--fg);padding:6px 14px;border-radius:6px;font:inherit;cursor:pointer}.btn.approve{border-color:var(--ok);color:var(--ok)}.btn.fix{border-color:var(--wait);color:var(--wait)}.btn.deny{border-color:var(--bad);color:var(--bad)}
table{border-collapse:collapse;width:100%}td{padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}
td.time{font-family:var(--mono);font-size:11px;color:var(--muted);white-space:nowrap;width:1%}td.type{white-space:nowrap;width:1%;font-weight:550}
.mono,pre{font-family:var(--mono);font-size:12px}pre{white-space:pre-wrap;word-break:break-word;margin:4px 0 0;background:var(--soft);padding:8px;border-radius:6px;max-height:320px;overflow:auto}
details summary{cursor:pointer;color:var(--muted);font-size:12px}
.ev-gate td.type{color:var(--wait)}.ev-error td.type,.ev-command_failed td.type{color:var(--bad)}.ev-workflow_end td.type{color:var(--ok)}
.turn{border-left:2px solid var(--line);padding:4px 0 4px 10px;margin:8px 0}.turn.tool{border-left-color:var(--accent)}.turn.deny{border-left-color:var(--bad)}.turn .who{font-size:11px;color:var(--muted)}
.yaml .k{color:var(--accent)}.yaml .c{color:var(--muted);font-style:italic}.yaml .s{color:var(--ok)}
.empty{color:var(--muted);padding:30px 0}
</style></head><body>
<header><h1 id="crew">Firstmate crew</h1><span class="sub" id="sub"></span><span class="spacer"></span><span class="meter"><span id="spend"></span><span class="bar"><i id="spendbar"></i></span></span><span class="pill waiting" id="open" hidden></span></header>
<div class="layout"><nav class="rail"><h2>Tasks</h2><div id="tasks"></div><h2>Crew</h2><div id="crewev" class="kv" style="padding:0 14px"></div></nav>
<main class="pane" id="pane"><div class="empty">Pick a task.</div></main></div>
<script>
const $=(id)=>document.getElementById(id);
const esc=(v)=>String(v??'').replace(/[&<>"]/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const time=(t)=>String(t||'').slice(11,19);
let sel=null,tab='overview',specCache=null;
try{const s=JSON.parse(localStorage.getItem('fm-sel')||'null');if(s)sel=s;tab=localStorage.getItem('fm-tab')||tab;}catch{}
function pick(w,k){sel={workflow:w,key:k};try{localStorage.setItem('fm-sel',JSON.stringify(sel))}catch{};refresh(true)}
function setTab(t){tab=t;try{localStorage.setItem('fm-tab',t)}catch{};refresh(true)}
function yaml(text){return esc(text).split('\n').map((l)=>{const c=l.indexOf('#');let code=l,com='';if(c>=0&&!/["'][^"']*#/.test(l.slice(0,c))){code=l.slice(0,c);com='<span class="c">'+l.slice(c)+'</span>'}code=code.replace(/^(\s*-?\s*)([A-Za-z_][\w-]*)(:)/,'$1<span class="k">$2</span>$3').replace(/(&quot;[^&]*?&quot;)/g,'<span class="s">$1</span>');return code+com}).join('\n')}
function detail(e){const skip=['at','type','workflow','key'];const o={};for(const[k,v]of Object.entries(e))if(!skip.includes(k))o[k]=v;return o}
function ev(e){const d=detail(e);let main='';
 if(e.type==='command'||e.type==='command_failed'){main='<span class="mono">'+esc(d.command)+'</span>'+(d.argv?' <span class="kv mono">'+esc(d.argv.join(' ')).slice(0,220)+'</span>':'')+(d.exit!==undefined?' <span class="kv">exit '+esc(d.exit)+' · '+esc(d.ms)+'ms</span>':'')+(d.message?'<div class="failed">'+esc(d.message)+'</div>':'')+(d.value!==undefined?'<details><summary>output</summary><pre>'+esc(typeof d.value==='string'?d.value:JSON.stringify(d.value,null,2))+'</pre></details>':'')}
 else if(e.type==='stage_start'){main='<b>'+esc(d.stage)+'</b> <span class="kv mono">'+esc(d.do)+'</span>'}
 else if(e.type==='stage_end'){main='<b>'+esc(d.stage)+'</b> <span class="kv">'+esc(d.ms)+'ms</span>'+(d.value!==undefined?'<details><summary>value</summary><pre>'+esc(typeof d.value==='string'?d.value:JSON.stringify(d.value,null,2))+'</pre></details>':'')}
 else if(e.type==='gate'||e.type==='decider'){main='<b>'+esc(d.gate)+'</b>: '+esc(d.verdict)+' by '+esc(d.by)+(d.reason?' <span class="kv">('+esc(d.reason)+')</span>':'')}
 else if(e.type==='agent'){main='→ '+esc(d.to)+' <span class="kv">$'+Number(d.cost_usd||0).toFixed(4)+'</span><details><summary>answer</summary><pre>'+esc(d.text)+'</pre></details>'}
 else if(e.type==='ask'){main='asked a person: '+esc(d.question)}
 else main='<span class="kv mono">'+esc(JSON.stringify(d)).slice(0,300)+'</span>';
 return '<tr class="ev-'+esc(e.type)+'"><td class="time">'+time(e.at)+'</td><td class="type">'+esc(e.type)+'</td><td>'+main+'</td></tr>'}
function askCard(a){const ctx=a.context||{};const f=Array.isArray(ctx.findings)?ctx.findings:[];
 const fs=f.map((x)=>'<div class="finding"><b>'+esc(x.id)+'</b> '+esc(x.severity)+' · '+esc(x.action)+' · '+esc(x.file||'')+'<div>'+esc(x.description)+'</div></div>').join('');
 const other=Object.entries(ctx).filter(([k])=>k!=='findings'&&k!=='help').map(([k,v])=>'<div class="kv"><b>'+esc(k)+'</b>: '+esc(typeof v==='string'?v:JSON.stringify(v)).slice(0,600)+'</div>').join('');
 const ans=a.answer?'<div class="done">Answered <b>'+esc(a.answer.verdict)+'</b>'+(a.answer.instructions?': '+esc(a.answer.instructions):'')+(a.answer.reason?' <span class="kv">('+esc(a.answer.reason)+')</span>':'')+'</div>'
  :'<textarea id="ins-'+esc(a.file)+'" placeholder="Instructions for a fix (optional)"></textarea><div class="btns"><button class="btn approve" onclick="decide(\''+esc(a.file)+'\',\'approve\')">Approve</button><button class="btn fix" onclick="decide(\''+esc(a.file)+'\',\'fix\')">Fix</button><button class="btn deny" onclick="decide(\''+esc(a.file)+'\',\'deny\')">Deny</button></div>';
 return '<div class="card ask'+(a.answer?' answered':'')+'"><div class="kv">gate <b>'+esc(a.gate)+'</b> · asked '+time(a.asked_at)+' UTC</div><q>'+esc(a.question)+'</q>'+other+fs+ans+'</div>'}
async function decide(id,verdict){const box=$('ins-'+id);const r=await fetch('/api/answer',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id,verdict,instructions:box?box.value:''})});const j=await r.json();if(!j.ok)alert(j.error);refresh(true)}
function trace(rows){if(!rows.length)return '<div class="empty">No agent turns yet.</div>';return rows.map((r)=>{
 if(r.event==='before_turn')return '<div class="turn"><div class="who">'+time(r.at)+' · to '+esc(r.agent)+'</div><pre>'+esc(r.input)+'</pre></div>';
 if(r.event==='before_response')return '<div class="turn"><div class="who">'+time(r.at)+' · '+esc(r.agent)+' answered</div><pre>'+esc(r.response)+'</pre></div>';
 if(r.event==='before_tool_call')return '<div class="turn tool'+(r.verdict==='deny'?' deny':'')+'"><div class="who">'+time(r.at)+' · '+esc(r.tool)+(r.verdict==='deny'?' · <span class="failed">denied: '+esc(r.reason)+'</span>':'')+'</div><pre>'+esc(typeof r.args==='string'?r.args:JSON.stringify(r.args,null,2))+'</pre></div>';
 if(r.event==='after_tool_call')return '<details class="turn tool"><summary>'+time(r.at)+' · '+esc(r.tool)+' result'+(r.error?' (error)':'')+'</summary><pre>'+esc(typeof r.result==='string'?r.result:JSON.stringify(r.result,null,2))+'</pre></details>';
 return ''}).join('')}
async function renderInstance(force){if(!sel)return;const focused=document.activeElement&&document.activeElement.tagName==='TEXTAREA';if(focused&&!force)return;
 const d=await (await fetch('/api/instance?workflow='+encodeURIComponent(sel.workflow)+'&key='+encodeURIComponent(sel.key))).json();if(!d){$('pane').innerHTML='<div class="empty">Gone.</div>';return}
 const s=d.summary;const tabs=['overview','trace','specs'].map((t)=>'<button class="'+(t===tab?'on':'')+'" onclick="setTab(\''+t+'\')">'+({overview:'Overview',trace:'Worker trace',specs:'Specs'}[t])+'</button>').join('');
 let html='<div class="head"><h3>'+esc(s.title)+'</h3><span class="pill '+esc(s.status)+'">'+esc(s.status)+'</span></div><div class="kv">'+esc(s.workflow)+' · <span class="mono">'+esc(s.key)+'</span> · now: '+esc(s.at)+' · spend $'+Number(s.spend).toFixed(3)+(s.pr?' · <a href="'+esc(s.pr)+'" target="_blank" rel="noreferrer">'+esc(s.pr.replace('https://github.com/',''))+'</a>':'')+'</div>'+(s.error?'<div class="failed" style="margin-top:6px">'+esc(s.error)+'</div>':'');
 html+='<div class="passage">'+d.passage.map((p,i)=>'<span class="step '+p.state+'" title="'+esc(p.do)+'">'+(i?'<span class="line"></span>':'')+'<span class="dot"></span>'+esc(p.id)+'</span>').join('')+'</div><div class="tabs">'+tabs+'</div>';
 if(tab==='overview'){const open=d.asks.filter((a)=>!a.answer),done=d.asks.filter((a)=>a.answer);
  html+=(d.asks.length?'<h2>Gates for a person</h2>'+open.map(askCard).join('')+done.map(askCard).join(''):'')+'<h2>Timeline</h2><div class="card"><table>'+d.events.slice().reverse().map(ev).join('')+'</table></div>'}
 else if(tab==='trace'){html+=trace(d.trace)}
 else{if(!specCache)specCache=await (await fetch('/api/specs')).json();html+=specCache.map((f)=>'<div class="card"><div class="kv mono">'+esc(f.name)+'</div><pre class="yaml">'+yaml(f.text)+'</pre></div>').join('')}
 const y=window.scrollY;$('pane').innerHTML=html;window.scrollTo(0,y)}
async function refresh(force){try{const s=await (await fetch('/api/state')).json();
 $('crew').textContent=s.crew.name+' crew';$('sub').textContent=s.crew.pattern+' · '+s.instances.length+' instances';$('spend').textContent='$'+s.spend.toFixed(3)+' of $'+s.cap.toFixed(2)+' today';$('spendbar').style.width=Math.min(100,100*s.spend/s.cap)+'%';
 const o=$('open');o.hidden=!s.open;o.textContent=s.open+' waiting on you';
 if(!sel&&s.instances.length)sel={workflow:s.instances[0].workflow,key:s.instances[0].key};
 $('tasks').innerHTML=s.instances.map((i)=>'<button class="task'+(sel&&sel.key===i.key&&sel.workflow===i.workflow?' sel':'')+'" onclick="pick(\''+esc(i.workflow)+'\',\''+esc(i.key)+'\')"><span class="t">'+esc(i.title)+'</span><span class="m"><span class="pill '+esc(i.status)+'">'+esc(i.status)+'</span>'+esc(i.workflow)+' · '+esc(i.at)+'</span></button>').join('')||'<div class="empty" style="padding:14px">No tasks yet.</div>';
 $('crewev').innerHTML=s.crewEvents.slice(0,12).map((e)=>'<div>'+time(e.at)+' '+esc(e.type)+' '+esc(JSON.stringify(detail(e))).slice(0,90)+'</div>').join('');
 await renderInstance(force)}catch(e){console.error(e)}}
refresh(true);setInterval(()=>refresh(false),3000);
</script></body></html>`;
