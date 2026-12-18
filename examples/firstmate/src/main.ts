/**
 * The Firstmate crew's host: runs examples/firstmate/crew.yaml for real.
 *
 *   node --conditions=crewcompose-source src/main.ts run --home <dir> --repo <checkout> [options]
 *       Start the always-on crew. Needs OPENROUTER_API_KEY (read once, then removed from the
 *       environment: only the metering proxy holds it), e.g. through `wh-vault run --only
 *       OPENROUTER_API_KEY -- ...`. Options: --repo-name <name> (default: the checkout's
 *       directory name), --pool <dir> (default <home>/pool), --cap <usd> (default 15), --port
 *       <n> (the dashboard, default 4791), --status-file <file> (a supervisor's status file:
 *       each question to a person appends a needs-decision line), --notify <json argv> (run
 *       after each such line), --worker-model / --mate-model <OpenRouter id>.
 *   ... send --home <dir> --title <title> --text <text> [--from captain]
 *       Put a message in the crew's inbox; the captain trigger turns it into a task.
 *   ... answer --home <dir> --id <ask id> --verdict approve|fix|deny [--instructions <text>] [--findings <ids>] [--reason <text>]
 *       Answer a question the crew put to a person.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DirectoryRegistry } from 'crewcompose';
import { serveDashboard } from './dashboard.ts';
import { startFirstmate } from './host.ts';
import { FileHumanChannel, type Answer } from './human.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const [command = 'help', ...rest] = process.argv.slice(2);
const { values } = parseArgs({
  args: rest,
  options: {
    home: { type: 'string' },
    repo: { type: 'string' },
    'repo-name': { type: 'string' },
    pool: { type: 'string' },
    cap: { type: 'string', default: '15' },
    port: { type: 'string', default: '4791' },
    'status-file': { type: 'string' },
    notify: { type: 'string' },
    'worker-model': { type: 'string' },
    'mate-model': { type: 'string' },
    from: { type: 'string', default: 'captain' },
    title: { type: 'string' },
    text: { type: 'string' },
    id: { type: 'string' },
    verdict: { type: 'string' },
    instructions: { type: 'string' },
    findings: { type: 'string' },
    reason: { type: 'string' },
  },
});

function need(name: keyof typeof values): string {
  const value = values[name];
  if (typeof value !== 'string' || value === '') {
    console.error(`--${name} is required`);
    process.exit(2);
  }
  return value;
}

const stamp = () => new Date().toISOString().slice(11, 19);

if (command === 'send') {
  const inbox = join(resolve(need('home')), 'inbox');
  mkdirSync(inbox, { recursive: true });
  const file = join(inbox, `${Date.now()}.json`);
  writeFileSync(file, `${JSON.stringify({ from: values.from, text: need('text'), data: { title: need('title') } }, null, 2)}\n`);
  console.log(file);
} else if (command === 'answer') {
  const verdict = need('verdict');
  if (!['approve', 'fix', 'deny'].includes(verdict)) throw new Error('--verdict must be approve, fix or deny');
  const answer: Answer = { verdict: verdict as Answer['verdict'] };
  if (values.instructions) answer.instructions = values.instructions;
  if (values.findings) answer.findings = values.findings;
  if (values.reason) answer.reason = values.reason;
  const dir = join(resolve(need('home')), 'asks', 'answers');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${need('id')}.json`);
  writeFileSync(file, `${JSON.stringify(answer, null, 2)}\n`);
  console.log(file);
} else if (command === 'run') {
  const home = resolve(need('home'));
  const repo = resolve(need('repo'));
  // Read the key once and take it out of the environment, so no command or harness inherits it.
  const apiKey = process.env.OPENROUTER_API_KEY ?? '';
  delete process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    console.error('OPENROUTER_API_KEY is not set (run through wh-vault run --only OPENROUTER_API_KEY -- ...)');
    process.exit(2);
  }
  const capUsd = Number(values.cap);
  const human = new FileHumanChannel({
    dir: join(home, 'asks'),
    statusFile: values['status-file'],
    notify: values.notify ? (JSON.parse(values.notify) as string[]) : undefined,
  });
  const firstmate = await startFirstmate({
    crewPath: join(root, 'examples/firstmate/crew.yaml'),
    registry: new DirectoryRegistry(join(root, 'registry'), { defaultRegistry: 'crewcompose' }),
    home,
    repo,
    repoName: values['repo-name'] ?? basename(repo),
    pool: resolve(values.pool ?? join(home, 'pool')),
    apiKey,
    capUsd,
    human,
    ...(values['worker-model'] ? { workerModel: values['worker-model'] } : {}),
    ...(values['mate-model'] ? { mateModel: values['mate-model'] } : {}),
    onEvent: (event) => {
      const { at: _at, type, workflow, key, ...rest } = event;
      const detail = JSON.stringify(rest);
      console.log(`${stamp()} ${type}${workflow ? ` ${workflow}` : ''}${key ? `/${key}` : ''} ${detail.length > 300 ? `${detail.slice(0, 300)}…` : detail}`);
    },
  });

  const definition = firstmate.crew.definition;
  const port = Number(values.port);
  const dashboard = await serveDashboard(
    {
      crew: definition,
      store: firstmate.crew.store,
      home,
      tracePath: firstmate.tracePath,
      spentUsd: () => firstmate.ledger.spentUsd,
      capUsd,
      spendByKey: () => firstmate.spend,
      specFiles: [definition.path!, ...definition.members.flatMap((m) => (m.kind === 'local' && m.agent.path ? [m.agent.path] : [])), ...definition.templates.flatMap((t) => (t.agent.path ? [t.agent.path] : []))],
    },
    port,
  );
  console.log(`${stamp()} firstmate: running; dashboard http://127.0.0.1:${port}/ ; cap ${capUsd} USD/day, spent ${firstmate.ledger.spentUsd.toFixed(4)}`);

  // The inbox: each message file is delivered to the crew's message triggers, then filed.
  const inbox = join(home, 'inbox');
  mkdirSync(join(inbox, 'handled'), { recursive: true });
  const poll = setInterval(() => {
    for (const name of readdirSync(inbox).filter((f) => f.endsWith('.json')).sort()) {
      const file = join(inbox, name);
      const message = JSON.parse(readFileSync(file, 'utf8')) as { from: string; text: string; data?: unknown };
      renameSync(file, join(inbox, 'handled', name));
      void firstmate.crew.deliver({ ...message, id: name });
    }
  }, 3_000);

  const shutdown = async () => {
    clearInterval(poll);
    dashboard.close();
    await firstmate.close();
    console.log(`${stamp()} firstmate: stopped; spent ${firstmate.ledger.spentUsd.toFixed(4)} USD today`);
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
} else {
  // Usage: this file's header comment.
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]!.replace(/^\/\*\*\n?/, '').replace(/^ \* ?/gm, ''));
  process.exit(command === 'help' ? 0 : 2);
}
