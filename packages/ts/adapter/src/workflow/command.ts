import { spawn } from 'node:child_process';
import { isAbsolute, relative, resolve } from 'node:path';
import { decode as decodeToon } from '@toon-format/toon';
import { BindingError } from '../errors.ts';
import type { Policy, Subject } from '../policy.ts';
import type { EnvironmentResolver, SecretResolver } from '../preflight.ts';
import type { EnvironmentNeed } from '../types.ts';
import { renderText, test, type Scope } from './template.ts';
import type { CommandSpec } from './types.ts';

/** A guard refused to run a command (`before_command`), or withheld its result (`after_command`). */
export class CommandDeniedError extends Error {
  readonly event: 'before_command' | 'after_command';
  constructor(event: 'before_command' | 'after_command', message: string) {
    super(message);
    this.name = 'CommandDeniedError';
    this.event = event;
  }
}

/** A command that ran and failed: an exit code it does not accept, a timeout, or output it could not read. */
export class CommandFailedError extends Error {
  readonly result: CommandResult | undefined;
  constructor(message: string, result?: CommandResult) {
    super(message);
    this.name = 'CommandFailedError';
    this.result = result;
  }
}

/** What one run of a command did. */
export interface CommandResult {
  command: string;
  argv: string[];
  cwd: string;
  exit: number;
  stdout: string;
  stderr: string;
  /** stdout read as the command's `output` says. */
  value: unknown;
  durationMs: number;
  attempts: number;
}

export interface CommandRunOptions {
  /** The values the command's templates read: the workflow's scope. `args` is added from `args`. */
  scope: Scope;
  /** The step's `with:` (or a tool call's arguments), rendered: the command reads them as `{{args.<name>}}`. */
  args: Record<string, unknown>;
  /** A step's `cwd:`, rendered; overrides the command's own. */
  cwd?: string | undefined;
  /** Relative working directories resolve from here. */
  baseDir: string;
  /** Runs `before_command` and `after_command`. */
  policy: Policy;
  /** The workflow, stage and gate the command runs for, for `match:`. */
  subject: Subject;
  secrets: SecretResolver;
  /** Fills `${env:NAME}` in the command's `env`, falling back to the crew's declared defaults. */
  environment?: { resolve: EnvironmentResolver; declared: Record<string, EnvironmentNeed> } | undefined;
  /** When the command is a workspace-bound agent's tool: its working directory must be inside this root. */
  within?: string | undefined;
  /** More for the command events' data: the instance, its gate decisions. */
  data?: Record<string, unknown> | undefined;
  /** The environment the command starts from. Default: the runtime's own. */
  env?: NodeJS.ProcessEnv | undefined;
  signal?: AbortSignal | undefined;
}

const MAX_OUTPUT = 16 * 1024 * 1024;
const SECRET = /\$\{secret:([A-Z][A-Z0-9_]*)\}/g;
const ENV = /\$\{env:([A-Z][A-Z0-9_]*)\}/g;

/** The argv a command would run with, its templates rendered against the scope. */
export function commandArgv(command: CommandSpec, scope: Scope): string[] {
  const argv: string[] = [];
  for (const arg of command.args) {
    if (typeof arg === 'string') argv.push(renderText(arg, scope));
    else if (test(arg.when, scope)) for (const a of arg.args) argv.push(renderText(a, scope));
  }
  return argv;
}

/** Read a command's stdout as its `output` says. */
export function parseOutput(output: CommandSpec['output'], stdout: string, exit: number): unknown {
  switch (output) {
    case 'exit':
      return exit;
    case 'lines':
      return stdout.split(/\r?\n/).filter((line) => line.trim() !== '');
    case 'json':
      return JSON.parse(stdout);
    case 'toon':
      return decodeToon(stdout.trim());
    default:
      return stdout.trim();
  }
}

/**
 * Run a declared command as a real process: its program with its rendered arguments, no
 * shell. `before_command` guards run first and can refuse it; an exit code outside `ok_exit`,
 * a timeout or unreadable output fails it (retried as `retry` says); `after_command` sees the
 * result and its guards can withhold it.
 */
export async function runCommand(command: CommandSpec, options: CommandRunOptions): Promise<CommandResult> {
  const scope: Scope = { ...options.scope, args: options.args };
  const argv = commandArgv(command, scope);
  const rawCwd = options.cwd ?? (command.cwd !== undefined ? renderText(command.cwd, scope) : undefined);
  const cwd = rawCwd === undefined || rawCwd === '' ? options.baseDir : isAbsolute(rawCwd) ? rawCwd : resolve(options.baseDir, rawCwd);
  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
  for (const [name, template] of Object.entries(command.env)) {
    env[name] = renderText(template, scope).replaceAll(SECRET, (_, secret: string) => {
      const value = options.secrets(secret);
      if (value === undefined) throw new BindingError(`command "${command.name}" needs secret ${secret}, which is not available`);
      return value;
    }).replaceAll(ENV, (_, key: string) => {
      const value = options.environment?.resolve(key) ?? options.environment?.declared[key]?.default;
      if (value === undefined) throw new BindingError(`command "${command.name}" needs environment value ${key}, which is not available`);
      return value;
    });
  }
  const outside = options.within !== undefined ? relative(options.within, cwd) : '';
  if (outside.startsWith('..') || isAbsolute(outside)) {
    throw new CommandDeniedError('before_command', `command "${command.name}" would run in ${cwd}, outside the workspace root ${options.within}`);
  }
  const line = [command.run, ...argv].join(' ');
  const subject: Subject = { ...options.subject, command: line };
  const data = { ...options.data, command: command.name, program: command.run, args: argv, cwd };

  const before = await options.policy.evaluate('before_command', data, subject);
  if (before.verdict === 'deny') throw new CommandDeniedError('before_command', `command "${command.name}" was refused: ${before.reason ?? 'denied'}`);

  const attempts = 1 + (command.retry?.max ?? 0);
  let failure: CommandFailedError | undefined;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1 && command.retry) await sleep(command.retry.everyMs, options.signal);
    const started = Date.now();
    let exit: number;
    let stdout: string;
    let stderr: string;
    try {
      ({ exit, stdout, stderr } = await spawnProcess(command.run, argv, { cwd, env, timeoutMs: command.timeoutMs, signal: options.signal }));
    } catch (error) {
      failure = new CommandFailedError(`command "${command.name}" (${line}) could not run: ${(error as Error).message}`);
      if (options.signal?.aborted) break;
      continue;
    }
    const result: CommandResult = { command: command.name, argv, cwd, exit, stdout, stderr, value: undefined, durationMs: Date.now() - started, attempts: attempt };
    if (command.output !== 'exit' && !command.okExit.includes(exit)) {
      const detail = (stderr.trim() || stdout.trim()).split('\n').slice(-5).join('\n');
      failure = new CommandFailedError(`command "${command.name}" (${line}) exited ${exit}${detail ? `: ${detail}` : ''}`, result);
      continue;
    }
    try {
      result.value = parseOutput(command.output, stdout, exit);
    } catch (error) {
      failure = new CommandFailedError(`command "${command.name}" printed output that is not ${command.output}: ${(error as Error).message}`, result);
      continue;
    }
    const after = await options.policy.evaluate('after_command', { ...data, exit, value: result.value }, subject);
    if (after.verdict === 'deny') throw new CommandDeniedError('after_command', `the result of command "${command.name}" was withheld: ${after.reason ?? 'denied'}`);
    return result;
  }
  throw failure ?? new CommandFailedError(`command "${command.name}" failed`);
}

interface SpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

function spawnProcess(program: string, argv: string[], options: SpawnOptions): Promise<{ exit: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(program, argv, { cwd: options.cwd, env: options.env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let settled = false;
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_OUTPUT) into.push(chunk);
    };
    child.stdout.on('data', collect(out));
    child.stderr.on('data', collect(err));
    const timer = options.timeoutMs !== undefined ? setTimeout(() => stop(`timed out after ${options.timeoutMs} ms`), options.timeoutMs) : undefined;
    const onAbort = () => stop('aborted');
    options.signal?.addEventListener('abort', onAbort, { once: true });
    function stop(reason: string) {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
      cleanup();
      reject(new Error(reason));
    }
    function cleanup() {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject((error as NodeJS.ErrnoException).code === 'ENOENT' ? new Error(`${program}: program not found`) : error);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise({ exit: code ?? (signal ? 128 : 1), stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

/** Wait, unless the signal aborts first. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
