#!/usr/bin/env node
// Stand-ins for tasks-axi, treehouse, no-mistakes and gh, so the Firstmate crew runs offline.
// Each tool is a symlink to this file; state lives in $FAKE_STATE/state.json, and every call is logged.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const tool = basename(process.argv[1]);
const args = process.argv.slice(2);
const dir = process.env.FAKE_STATE;
const file = join(dir, 'state.json');
const state = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { tasks: [], nm: 0, merged: [] };
appendFileSync(join(dir, 'calls.log'), `${tool} ${args.join(' ')}\n`);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const save = () => writeFileSync(file, JSON.stringify(state));
const task = (id) => state.tasks.find((t) => t.id === id);

if (tool === 'tasks-axi') {
  const [verb, id] = args;
  if (verb === 'list') {
    const queued = state.tasks.filter((t) => t.state === 'queued');
    console.log(queued.length === 0 ? 'count: 0\ntasks: 0 queued tasks in this backlog' : `count: ${queued.length}\ntasks[${queued.length}]{id,state,title,body}:\n${queued.map((t) => `  ${t.id},queued,${t.title},${t.body}`).join('\n')}`);
  } else if (verb === 'add') {
    const t = { id: `task-${state.tasks.length + 1}`, title: flag('--mint'), body: flag('--body'), state: 'queued' };
    state.tasks.push(t);
    console.log(JSON.stringify({ ok: true, task: t }));
  } else {
    const t = task(id);
    t.state = { start: 'in_flight', done: 'done', hold: 'held' }[verb];
    console.log(JSON.stringify({ ok: true, task: t }));
  }
} else if (tool === 'treehouse') {
  if (args[0] === 'get') {
    const path = join(dir, `wt-${flag('-b').replace('/', '-')}`);
    execFileSync('git', ['worktree', 'add', '-q', '-b', flag('-b'), path], { stdio: 'ignore' });
    console.log(JSON.stringify({ path, lease_id: 'l1', base_branch: 'main' }));
  } else execFileSync('git', ['worktree', 'remove', '--force', args.at(-1)], { stdio: 'ignore' });
} else if (tool === 'no-mistakes') {
  // As `no-mistakes axi` prints them: a review gate with one auto-fix finding, then (after the fix)
  // one with an ask-user finding, then checks-passed.
  const verb = args[1];
  if (verb === 'abort') console.log('aborted: true');
  else {
    if (verb === 'respond') state.nm += 1;
    const gates = [
      'run:\n  id: R1\n  status: running\ngate:\n  step: review\n  status: awaiting_approval\n  findings[1]{id,severity,file,line,action,description}:\n    r1,warning,src/a.js,,auto-fix,Error ignored',
      'run:\n  id: R1\n  status: running\ngate:\n  step: review\n  status: awaiting_approval\n  findings[1]{id,severity,file,action,description}:\n    r2,error,src/a.js,ask-user,Changes public behaviour',
      'outcome: checks-passed\nhelp[1]: PR https://github.com/o/r/pull/7 is ready',
    ];
    console.log(gates[Math.min(state.nm, 2)]);
  }
} else if (tool === 'gh') {
  if (args[1] === 'view') console.log(JSON.stringify({ url: 'https://github.com/o/r/pull/7', number: 7, state: 'OPEN', isDraft: false, headRefName: 'fm/task-1' }));
  else if (args[1] === 'checks') console.log(JSON.stringify([{ name: 'test', state: 'SUCCESS', bucket: 'pass' }]));
  else if (args[1] === 'merge') state.merged.push(args[2]);
}
save();
