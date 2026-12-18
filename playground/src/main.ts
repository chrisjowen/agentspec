/**
 * The playground runner: the API behind the site's /playground page.
 *
 *   OPENROUTER_API_KEY       the key the metering proxy uses; without it the API answers but runs nothing
 *   PORT                     default 8787
 *   HOST                     default 0.0.0.0
 *   DAILY_CAP_USD            the site-wide daily spend cap, default 10
 *   LEDGER_PATH              where today's spend is kept across restarts (default: none, in memory)
 *   PLAYGROUND_WORK_DIR      session files and harness scratch space (default: <tmp>/crewcompose-playground)
 *   CREWCOMPOSE_ROOT           the repository root holding registry/ and examples/handlers.yaml
 *   MAX_ACTIVE_TURNS         turns that may run at once across all sessions (default 3)
 *   MAX_SESSIONS             open sessions at once (default 24)
 *   KEST_SIDECAR             the crewcompose-kest command (optional: Kest is installed separately); without
 *                            it, files that use Kest are refused
 *   MAX_KEST_SESSIONS        sessions with a Kest sidecar at once (default 4)
 */
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DirectoryRegistry } from 'crewcompose';
import { liveAdapter } from './harness.ts';
import { Ledger } from './ledger.ts';
import { MeteringProxy } from './proxy.ts';
import { playgroundServer } from './server.ts';
import { Playground } from './session.ts';

const root = resolve(process.env.CREWCOMPOSE_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), '../..'));
// Read the key once and take it out of the environment, so no harness process inherits it.
const apiKey = process.env.OPENROUTER_API_KEY ?? '';
delete process.env.OPENROUTER_API_KEY;

const ledger = new Ledger({ capUsd: Number(process.env.DAILY_CAP_USD ?? 10), path: process.env.LEDGER_PATH || undefined });
const proxy = new MeteringProxy({ apiKey, ledger });
await proxy.listen();
const playground = new Playground({
  proxy,
  ledger,
  registry: new DirectoryRegistry(join(root, 'registry'), { defaultRegistry: 'crewcompose' }),
  handlersPath: join(root, 'examples/handlers.yaml'),
  adapters: liveAdapter,
  workRoot: process.env.PLAYGROUND_WORK_DIR ?? join(tmpdir(), 'crewcompose-playground'),
  maxActiveTurns: Number(process.env.MAX_ACTIVE_TURNS ?? 3),
  maxSessions: Number(process.env.MAX_SESSIONS ?? 24),
  kestCommand: process.env.KEST_SIDECAR || undefined,
  maxKestSessions: Number(process.env.MAX_KEST_SESSIONS ?? 4),
});
const sweeper = setInterval(() => playground.sweep(), 60_000);

const server = playgroundServer(playground, { live: apiKey !== '' });
const port = Number(process.env.PORT ?? 8787);
server.listen(port, process.env.HOST ?? '0.0.0.0', () => {
  console.log(`playground: listening on :${port} (${apiKey ? 'live' : 'no OPENROUTER_API_KEY: checks only'}; daily cap ${ledger.capUsd} USD, spent ${ledger.spentUsd.toFixed(4)}; Kest ${process.env.KEST_SIDECAR ? 'on' : 'off'})`);
});

const shutdown = async () => {
  clearInterval(sweeper);
  server.close();
  await playground.closeAll();
  await proxy.close();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
