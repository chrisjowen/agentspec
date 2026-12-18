import { appendFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { HandlerRegistry, type GateDecision, type GateRequest, type GuardResult, type PolicyEvent } from '@crewcompose/adapter';

/** A finding row of a no-mistakes gate, as `no-mistakes axi` prints it. */
export interface Finding {
  id: string;
  severity?: string;
  file?: string;
  line?: string | number;
  action?: string;
  description?: string;
}

/**
 * The crew's own call on a no-mistakes gate, as a Firstmate makes it: hand the auto-fix findings
 * to the pipeline to fix, approve a gate whose findings are all informational, and pass anything
 * else (ask-user findings, a gate with no findings table, an action it does not know) on to a person.
 */
export function nmFindings(request: GateRequest): GateDecision {
  const findings = request.context.findings;
  if (!Array.isArray(findings)) return { verdict: 'ask', reason: `the ${String(request.context.step)} gate has no findings table to judge` };
  const rows = findings as Finding[];
  const unknown = rows.filter((f) => !['auto-fix', 'no-op'].includes(String(f.action)));
  if (unknown.length > 0) return { verdict: 'ask', reason: `findings ${unknown.map((f) => f.id).join(', ')} are not the crew's to decide (${[...new Set(unknown.map((f) => f.action))].join(', ')})` };
  const fixable = rows.filter((f) => f.action === 'auto-fix');
  if (fixable.length > 0) return { verdict: 'fix', reason: `${fixable.length} auto-fix finding(s)`, data: { findings: fixable.map((f) => f.id).join(',') } };
  return { verdict: 'approve', reason: rows.length > 0 ? 'only informational findings' : 'no findings' };
}

/** `allow-commands`: only programs on the list run. */
export function allowCommands(event: PolicyEvent, config: Record<string, unknown>): GuardResult {
  const allow = Array.isArray(config.allow) ? config.allow.map(String) : [];
  const program = String(event.data.program ?? '');
  return allow.includes(program) ? 'allow' : { verdict: 'deny', reason: `${program} is not one of the crew's commands (${allow.join(', ')})` };
}

/** `require-gate`: a command runs only once the named gate of the same instance has approved. */
export function requireGate(event: PolicyEvent, config: Record<string, unknown>): GuardResult {
  const gate = String(config.gate);
  const gates = (event.data.gates ?? {}) as Record<string, { verdict?: string; by?: string }>;
  const decision = gates[gate];
  if (decision?.verdict === 'approve') return 'allow';
  return { verdict: 'deny', reason: `"${event.command ?? event.data.command}" needs gate "${gate}" approved first${decision ? ` (it is ${decision.verdict})` : ''}` };
}

const FILE_TOOLS = ['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep', 'LS'];
const PATH_ARGS = ['file_path', 'path', 'notebook_path'];
/** Shell commands a worker must leave to the supervisor: publishing, the crew's own tools, the network. */
const FORBIDDEN_SHELL = /(^|[\s;&|(`/])(git\s+(push|remote|config|worktree)|gh|no-mistakes|treehouse|tasks-axi|curl|wget|ssh|scp|sudo|npm\s+publish)(\s|$)/;

/** The real path of `path`, resolving symlinks in it or in its nearest existing ancestor (for a path not yet created). */
function realContaining(path: string): string {
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return path;
    current = parent;
  }
  return current === path ? realpathSync(current) : resolve(realpathSync(current), relative(current, path));
}

/**
 * `stay-in-worktree`: a worker's file tools stay inside its worktree, and its shell leaves
 * publishing and the crew's own tools to the supervisor. `worktreeOf` maps a session to the
 * directory its harness was started in.
 */
export function stayInWorktree(worktreeOf: (sessionId: string) => string | undefined) {
  return (event: PolicyEvent): GuardResult => {
    const root = worktreeOf(event.session.id);
    if (!root) return { verdict: 'deny', reason: 'this session has no worktree' };
    const args = (event.data.args ?? {}) as Record<string, unknown>;
    if (event.tool && FILE_TOOLS.includes(event.tool)) {
      const realRoot = realContaining(root);
      for (const key of PATH_ARGS) {
        const value = args[key];
        if (typeof value !== 'string') continue;
        const inside = relative(realRoot, realContaining(resolve(root, value)));
        if (inside.startsWith('..') || isAbsolute(inside)) return { verdict: 'deny', reason: `${value} is outside your worktree (${root})` };
      }
    }
    if (event.tool === 'Bash' && FORBIDDEN_SHELL.test(String(args.command ?? ''))) {
      return { verdict: 'deny', reason: 'the supervisor commits, pushes, validates and opens pull requests; leave those to it' };
    }
    return 'allow';
  };
}

/** One line of the crew's own status log for a hook event. */
export function statusLine(event: PolicyEvent & { verdict: string }, now = new Date()): string {
  const data = event.data;
  const where = [event.workflow, (data.key as string | undefined) ?? '', event.stage ?? (data.stage as string | undefined), event.gate].filter(Boolean).join(' ');
  const what =
    event.name === 'on_gate'
      ? `${String((data.decision as { verdict?: string })?.verdict)} by ${String((data.decision as { by?: string })?.by)}`
      : event.name === 'on_workflow_end'
        ? `${String(data.status)}${data.error ? `: ${String(data.error)}` : ''}`
        : event.name === 'on_workflow_start'
          ? `started ${String(data.key ?? '')}`
          : 'done';
  return `${now.toISOString()} ${event.name} ${where}: ${what}`;
}

export interface HandlerOptions {
  /** The crew's own status log. */
  statusLog: string;
  worktreeOf: (sessionId: string) => string | undefined;
}

/** The handlers the Firstmate crew names, bound to code. */
export function firstmateHandlers(options: HandlerOptions): HandlerRegistry {
  mkdirSync(dirname(options.statusLog), { recursive: true });
  return new HandlerRegistry()
    .hook('status-log', (event) => appendFileSync(options.statusLog, `${statusLine(event)}\n`), { description: "Appends each event to the crew's own status log." })
    .guard('allow-commands', allowCommands, {
      description: 'Allows only commands whose program is on the list.',
      schema: { type: 'object', required: ['allow'], properties: { allow: { type: 'array', minItems: 1, items: { type: 'string' } } }, additionalProperties: false },
    })
    .guard('require-gate', requireGate, {
      description: 'Allows a command only once the named gate has approved, in the same workflow instance.',
      schema: { type: 'object', required: ['gate'], properties: { gate: { type: 'string' } }, additionalProperties: false },
    })
    .gate('nm-findings', nmFindings, { description: 'Fixes the auto-fix findings of a no-mistakes gate, approves when there are none, and passes anything else on.' })
    .guard('stay-in-worktree', stayInWorktree(options.worktreeOf), { description: "Keeps an agent's file and shell tools inside its working directory." });
}
