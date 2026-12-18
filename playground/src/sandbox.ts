import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import type { HarnessAdapter, ResolvedAgent, ResolvedCrew, SessionPlan, ToolCallGate, ToolCallInfo } from '@crewcompose/adapter';

/** Limits on what a visitor may send. */
export const LIMITS = {
  /** Largest JSON body the API reads, in bytes. */
  bodyBytes: 96 * 1024,
  /** Largest turn body: the attached files' base64 and the message. */
  turnBodyBytes: 17 * 1024 * 1024,
  files: 16,
  fileBytes: 24 * 1024,
  totalBytes: 64 * 1024,
  messageChars: 4000,
  turnsPerSession: 30,
  /** Files attached to one turn (decimal megabytes, as `io.max_bytes` counts them). */
  media: { parts: 4, partBytes: 5_000_000, turnBytes: 12_000_000 },
  /** Real web searches (OpenRouter's web plugin) per turn, across the whole crew. */
  searchesPerTurn: 6,
  /** Crew limits are clamped to these, whatever the file says. */
  crew: { maxMessages: 16, maxRounds: 3, timeoutMs: 4 * 60_000 },
} as const;

const PATH = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;
// `.svg` for a `file:` icon (agent/v1 §3.1.1); the validator refuses an SVG that is not safe to render.
const EXTENSIONS = /\.(ya?ml|md|txt|json|rego|cedar|svg)$/;

/** A problem with the request itself, before any file is read: answered with 400. */
export class RequestError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'RequestError';
    this.status = status;
  }
}

/** Check a visitor's file set: relative POSIX paths inside the set, text files only, within the size limits. */
export function checkFiles(files: unknown, entry: unknown): { files: Record<string, string>; entry: string } {
  if (typeof files !== 'object' || files === null || Array.isArray(files)) throw new RequestError('files must be an object of path → text');
  const entries = Object.entries(files as Record<string, unknown>);
  if (entries.length === 0) throw new RequestError('no files');
  if (entries.length > LIMITS.files) throw new RequestError(`at most ${LIMITS.files} files`);
  let total = 0;
  const out: Record<string, string> = {};
  for (const [path, text] of entries) {
    if (!PATH.test(path) || path.split('/').some((part) => part === '..' || part === '.')) throw new RequestError(`bad file path "${path}"`);
    if (!EXTENSIONS.test(path)) throw new RequestError(`"${path}": only .yaml, .yml, .md, .txt, .json, .rego, .cedar and .svg files`);
    if (typeof text !== 'string') throw new RequestError(`"${path}" must be text`);
    const bytes = Buffer.byteLength(text);
    if (bytes > LIMITS.fileBytes) throw new RequestError(`"${path}" is over ${LIMITS.fileBytes / 1024} KB`);
    total += bytes;
    out[path] = text;
  }
  if (total > LIMITS.totalBytes) throw new RequestError(`the files are over ${LIMITS.totalBytes / 1024} KB together`);
  if (typeof entry !== 'string' || !Object.hasOwn(out, entry)) throw new RequestError('entry must name one of the files');
  if (!/\.ya?ml$/.test(entry)) throw new RequestError('the entry must be a YAML file');
  return { files: out, entry };
}

/** Write a checked file set to a fresh directory under `root`. */
export async function writeFiles(root: string, files: Record<string, string>): Promise<string> {
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'files-'));
  for (const [path, text] of Object.entries(files)) {
    const target = resolve(dir, path);
    if (!target.startsWith(dir + sep)) throw new RequestError(`bad file path "${path}"`);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text);
  }
  return dir;
}

/** One part of a file the playground will not run, with where it is. */
export interface SandboxIssue {
  file: string | undefined;
  pointer: string;
  message: string;
}

function agentIssues(agent: ResolvedAgent, file: string | undefined, out: SandboxIssue[]): void {
  for (const server of agent.mcp) {
    out.push({ file, pointer: `/mcp/${server.name}`, message: `MCP servers are off in the playground (it would ${server.transport === 'stdio' ? 'run a command on the server' : 'call another server'})` });
  }
  for (const tool of agent.tools) {
    if (tool.kind === 'remote') out.push({ file, pointer: `/tools/${tool.name}`, message: 'remote agents are off in the playground' });
    if (tool.kind === 'agent') agentIssues(tool.agent, tool.agent.path ?? file, out);
  }
}

/** What a loaded agent or crew uses that the playground will not run: MCP servers and remote agents. */
export function sandboxIssues(subject: { kind: 'agent'; agent: ResolvedAgent } | { kind: 'crew'; crew: ResolvedCrew }): SandboxIssue[] {
  const out: SandboxIssue[] = [];
  if (subject.kind === 'agent') agentIssues(subject.agent, subject.agent.path, out);
  else {
    for (const member of subject.crew.members) {
      if (member.kind === 'remote') out.push({ file: subject.crew.path, pointer: `/members/${member.name}`, message: 'remote members are off in the playground' });
      else agentIssues(member.agent, member.agent.path, out);
    }
  }
  return out;
}

/** Clamp a crew's limits to the playground's, returning what changed. */
export function clampCrew(crew: ResolvedCrew): string[] {
  const changed: string[] = [];
  const { maxMessages, maxRounds, timeoutMs } = LIMITS.crew;
  const limits = crew.limits;
  if (limits.maxMessages === undefined || limits.maxMessages > maxMessages) {
    changed.push(`max_messages ${limits.maxMessages ?? 'unset'} → ${maxMessages}`);
    limits.maxMessages = maxMessages;
  }
  if (limits.maxRounds !== undefined && limits.maxRounds > maxRounds) {
    changed.push(`max_rounds ${limits.maxRounds} → ${maxRounds}`);
    limits.maxRounds = maxRounds;
  }
  if (limits.timeoutMs === undefined || limits.timeoutMs > timeoutMs) {
    changed.push(`timeout ${limits.timeoutMs === undefined ? 'unset' : `${Math.round(limits.timeoutMs / 1000)}s`} → ${timeoutMs / 1000}s`);
    limits.timeoutMs = timeoutMs;
  }
  return changed;
}

/**
 * Harness built-in tools a playground session may use, by harness. Everything else the
 * harness offers (shell, file edits, web fetch) is denied before the agent's guards run.
 */
const BUILTINS: Record<string, readonly string[]> = {
  'claude-agent-sdk': ['Skill', 'Agent', 'Task', 'TodoWrite'],
  // Deep Agents' file tools work on the in-memory state and the read-only /skills/ mount.
  deepagents: ['task', 'write_todos', 'ls', 'read_file', 'write_file', 'edit_file', 'glob', 'grep'],
  pi: ['read'],
};

/** Where Pi's skills are written: the only place its `read` tool may look. */
export const SKILLS_PREFIX = join(tmpdir(), 'crewcompose-skills-');

/** Why a tool call leaves the sandbox, or undefined when it may run. */
export function sandboxRefusal(harness: string, plan: SessionPlan, info: ToolCallInfo): string | undefined {
  if (plan.tools.some((t) => t.name === info.tool) || plan.subagents.some((s) => s.name === info.tool)) return undefined;
  if (info.mcp !== undefined) return 'MCP tools are off in the playground';
  if (!(BUILTINS[harness] ?? []).includes(info.tool)) return `the harness tool ${info.harnessName} is off in the playground`;
  if (harness === 'pi' && info.tool === 'read') {
    const path = String(info.args.path ?? info.args.file_path ?? '');
    // Absolute paths only: a relative one resolves against Pi's working directory, not ours.
    if (!isAbsolute(path) || !normalize(path).startsWith(SKILLS_PREFIX)) return 'the playground lets Pi read its skills only';
  }
  return undefined;
}

/**
 * The adapter with the sandbox around it: every tool call, in the session and in its
 * native sub-agents, is checked against {@link sandboxRefusal} before the agent's guards.
 */
export function sandboxed(inner: HarnessAdapter, onRefusal: (info: ToolCallInfo, reason: string) => void): HarnessAdapter {
  const wrap = (plan: SessionPlan): SessionPlan => {
    const gate: ToolCallGate = {
      before: async (info) => {
        const reason = sandboxRefusal(inner.id, plan, info);
        if (reason) {
          onRefusal(info, reason);
          return { allowed: false, reason };
        }
        return plan.gate.before(info);
      },
      after: (info, result, isError, parts) => plan.gate.after(info, result, isError, parts),
    };
    return { ...plan, gate, subagents: plan.subagents.map((s) => ({ ...s, plan: wrap(s.plan) })) };
  };
  return {
    id: inner.id,
    capabilities: inner.capabilities,
    crew: inner.crew,
    prepare: (agent) => inner.prepare(agent),
    createSession: (plan) => inner.createSession(wrap(plan)),
  };
}
