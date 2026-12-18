import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, resolve, sep } from 'node:path';
import type { HandlerEntry, HandlerRegistry, PolicyEvent, ResolvedAgent, ResolvedCrew, Verdict } from '@crewcompose/adapter';
import { KEST_HANDLER, kestApplier, KestClient, registerKest } from '@crewcompose/kest';
import type { SandboxIssue } from './sandbox.ts';

/**
 * Kest in the playground. Kest (PolyForm Shield 1.0.0, never bundled with crewcompose) runs only
 * where the runner was given its sidecar (`KEST_SIDECAR`, the `crewcompose-kest` command): the
 * production image installs it as an optional extra. A session whose files use Kest gets a
 * sidecar of its own, bound to the session's files and signing with a key made for the session,
 * and stopped with it.
 */

type Loaded = { kind: 'agent'; agent: ResolvedAgent } | { kind: 'crew'; crew: ResolvedCrew };

/** Every agent of a file set: the agent, or each local crew member, and their agent tools. */
function agentsOf(loaded: Loaded): ResolvedAgent[] {
  const out: ResolvedAgent[] = [];
  const visit = (agent: ResolvedAgent) => {
    out.push(agent);
    for (const tool of agent.tools) if (tool.kind === 'agent') visit(tool.agent);
  };
  if (loaded.kind === 'agent') visit(loaded.agent);
  else for (const member of loaded.crew.members) if (member.kind === 'local') visit(member.agent);
  return out;
}

/** Each kest hook and guard entry, with the file that names it. */
function kestEntries(loaded: Loaded): { file: string | undefined; event: string; entry: HandlerEntry }[] {
  const out: { file: string | undefined; event: string; entry: HandlerEntry }[] = [];
  const collect = (file: string | undefined, sections: Record<string, HandlerEntry[]>[]) => {
    for (const section of sections) {
      for (const [event, entries] of Object.entries(section)) {
        for (const entry of entries) if (entry.handler === KEST_HANDLER) out.push({ file, event, entry });
      }
    }
  };
  if (loaded.kind === 'crew') collect(loaded.crew.path, [loaded.crew.guards, loaded.crew.hooks]);
  for (const agent of agentsOf(loaded)) collect(agent.path, [agent.guards, agent.hooks]);
  return out;
}

/** The agent whose `kest:` block configures the session's Kest, if one declares kest@1. */
function settingsAgent(loaded: Loaded): ResolvedAgent | undefined {
  return agentsOf(loaded).find((a) => a.path && a.extensions.some((e) => e.id === 'kest' && e.blocks.kest !== undefined));
}

/** Whether the files use Kest: a kest hook or guard, or an agent that declares kest@1. */
export function usesKest(loaded: Loaded): boolean {
  return kestEntries(loaded).length > 0 || agentsOf(loaded).some((a) => a.extensions.some((e) => e.id === 'kest'));
}

/**
 * What the playground will not let Kest read: every kest policy must be a `.rego` or `.cedar`
 * file of the visitor's own file set (the sidecar reads whatever path a policy names).
 */
export function kestIssues(loaded: Loaded, dir: string, installed: boolean): SandboxIssue[] {
  const entries = kestEntries(loaded);
  if (!usesKest(loaded)) return [];
  if (!installed) {
    const first = entries[0];
    return [{ file: first?.file, pointer: first ? first.entry.source : '/extensions', message: 'Kest is not installed on this playground runner' }];
  }
  const out: SandboxIssue[] = [];
  for (const { file, entry } of entries) {
    const ref = entry.with.policy;
    if (typeof ref !== 'string') continue;
    const target = resolve(file ? dirname(file) : dir, ref.replace(/^file:/, ''));
    if (!target.startsWith(dir + sep)) out.push({ file, pointer: `${entry.source}/with/policy`, message: `the policy ${ref} is outside the file set` });
    else if (!/\.(rego|cedar)$/.test(target)) out.push({ file, pointer: `${entry.source}/with/policy`, message: `the policy ${ref} must be a .rego or .cedar file in the playground` });
  }
  return out;
}

/** A signed lineage entry, as the trace shows it. */
export interface KestEntryView {
  lineage: string;
  operation: string;
  agent: string;
  event: string;
  verdict?: string;
  trust: number;
  taints: string[];
  added: string[];
  removed: string[];
  signer: string;
  chainTip: string;
}

/** The payload of a Kest entry (a JWS compact string), without checking its signature. */
export function entryPayload(jws: string): Record<string, unknown> {
  const part = jws.split('.')[1] ?? '';
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** The lineage a crew/v1 event belongs to: its crew run (a member's session is `<run>:<member>`), else its session. */
export const lineageKey = (event: PolicyEvent) => event.session.id.split(':')[0]!;

const strings = (value: unknown) => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);

/** A KestClient that reports each entry the hook signs, and remembers the lineages it wrote to. */
export class TracedKestClient extends KestClient {
  readonly lineages = new Set<string>();
  onEntry: ((entry: KestEntryView) => void) | undefined;

  override async hook(event: PolicyEvent & { verdict?: Verdict }, config: Record<string, unknown>): Promise<{ entry: string; chain_tip: string }> {
    const result = await super.hook(event, config);
    const lineage = lineageKey(event);
    this.lineages.add(lineage);
    const payload = entryPayload(result.entry);
    const labels = (payload.labels ?? {}) as Record<string, unknown>;
    this.onEntry?.({
      lineage,
      operation: String(payload.operation ?? event.name),
      agent: String(labels.agent ?? event.session.agent),
      event: String(labels.event ?? event.name),
      ...(typeof labels.verdict === 'string' ? { verdict: labels.verdict } : {}),
      trust: Number(payload.trust_score ?? 0),
      taints: strings(payload.taints),
      added: strings(payload.added_taints),
      removed: strings(payload.removed_taints),
      signer: String(labels.principal ?? ''),
      chainTip: result.chain_tip,
    });
    return result;
  }
}

/** Register the kest handlers for a file set that is only checked, never run: nothing calls the sidecar. */
export function registerKestForCheck(handlers: HandlerRegistry): void {
  registerKest(handlers, new KestClient({ url: 'http://127.0.0.1:9' }));
}

export const kestExtensions = { kest: kestApplier };

/** The sidecar refused to start: a policy that does not load, a bad kest block. Shown to the visitor. */
export class KestStartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KestStartError';
  }
}

/** A session's running sidecar. */
export class KestSidecar {
  readonly client: TracedKestClient;
  readonly #child: ChildProcess;

  constructor(url: string, child: ChildProcess) {
    this.client = new TracedKestClient({ url });
    this.#child = child;
  }

  close(): void {
    if (this.#child.exitCode === null) this.#child.kill('SIGTERM');
  }
}

/**
 * Start `crewcompose-kest serve` for a session: on a free loopback port, bound to the session's entry
 * file, with the `kest:` block of the agent that declares kest@1, and only the environment it needs.
 * The signing key the block names is a fresh one, made for this session.
 */
export async function startKestSidecar(command: string, loaded: Loaded, dir: string, entry: string, startMs = 30_000): Promise<KestSidecar> {
  const settings = settingsAgent(loaded);
  const args = ['serve', '--host', '127.0.0.1', '--port', '0', '--root', dir, '--bind', resolve(dir, entry), ...(settings?.path ? ['--settings', settings.path] : [])];
  const block = settings?.extensions.find((e) => e.id === 'kest')?.blocks.kest as { signing_key?: unknown } | undefined;
  const secret = /^\$\{secret:([A-Z][A-Z0-9_]*)\}$/.exec(String(block?.signing_key ?? ''))?.[1];
  const env: Record<string, string> = {
    ...(secret ? { [secret]: randomBytes(32).toString('hex') } : {}),
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: dir,
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONUNBUFFERED: '1',
  };
  const child = spawn(command, args, { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const scrub = (text: string) => text.split(`${dir}/`).join('').trim();
  try {
    const url = await new Promise<string>((done, fail) => {
      const timer = setTimeout(() => fail(new KestStartError('the Kest sidecar did not start in time')), startMs);
      const read = (chunk: Buffer) => {
        if (output.length < 16_384) output += chunk.toString();
        const found = /listening on (http:\/\/\S+)/.exec(output);
        if (found) {
          clearTimeout(timer);
          done(found[1]!);
        }
      };
      child.stdout!.on('data', read);
      child.stderr!.on('data', read);
      child.on('error', (error) => {
        clearTimeout(timer);
        fail(new KestStartError(`the Kest sidecar could not run: ${error.message}`));
      });
      child.on('exit', () => {
        clearTimeout(timer);
        // Its error is the line it prefixes with its name, and whatever an engine printed after it.
        const said = scrub(output);
        const from = said.lastIndexOf('crewcompose-kest: ');
        const message = (from < 0 ? said : said.slice(from + 'crewcompose-kest: '.length)).replace(/\s+/g, ' ').trim();
        fail(new KestStartError(message.slice(0, 600) || 'the Kest sidecar stopped'));
      });
    });
    return new KestSidecar(url, child);
  } catch (error) {
    if (child.exitCode === null) child.kill('SIGTERM');
    throw error;
  }
}
