import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GateDecision, HumanChannel, HumanRequest } from '@crewcompose/adapter';

/** A person's answer, as written to `<dir>/answers/<id>.json`. */
export interface Answer {
  verdict: 'approve' | 'fix' | 'deny';
  reason?: string;
  instructions?: string;
  /** For a no-mistakes gate: the finding ids to fix (default: every finding the gate showed). */
  findings?: string;
  /** Where the answer came from; `dashboard` answers close the status line's decision themselves. */
  via?: string;
}

export interface FileHumanOptions {
  /** Holds `asks/<id>.json` (each question) and `answers/<id>.json` (each answer). */
  dir: string;
  /** The status file a supervisor watches; each new question appends one needs-decision line. */
  statusFile?: string | undefined;
  /** Run after each status line is appended (program and arguments), as the supervisor's status contract asks. */
  notify?: string[] | undefined;
  /** Prefix for the status line's decision key. */
  keyPrefix?: string;
  pollMs?: number;
}

/** A file-name-safe id for a gate request: `ship/t-1/merge/1` → `ship--t-1--merge--1`. */
export function askId(request: { id: string }): string {
  return request.id.replace(/[^A-Za-z0-9._-]+/g, '--');
}

/** The decision an answer file gives, filling a fix's finding ids from the gate's findings when the person named none. */
export function decisionOf(answer: Answer, request: HumanRequest): GateDecision {
  const findings = request.context.findings;
  const ids = answer.findings ?? (Array.isArray(findings) ? findings.map((f) => String((f as { id: unknown }).id)).join(',') : undefined);
  return {
    verdict: answer.verdict,
    ...(answer.reason ? { reason: answer.reason } : {}),
    ...(answer.instructions ? { instructions: answer.instructions } : {}),
    ...(answer.verdict === 'fix' && ids ? { data: { findings: ids } } : {}),
  };
}

/**
 * Puts gates to a person through files: the question goes to `asks/<id>.json` and, once, to a
 * `needs-decision` line in the supervising status file; the answer is read from
 * `answers/<id>.json`. A repeated question (after a restart) reuses both, so nothing is asked twice.
 */
export class FileHumanChannel implements HumanChannel {
  readonly #options: FileHumanOptions;

  constructor(options: FileHumanOptions) {
    this.#options = options;
    mkdirSync(join(options.dir, 'asks'), { recursive: true });
    mkdirSync(join(options.dir, 'answers'), { recursive: true });
  }

  async ask(request: HumanRequest, signal: AbortSignal): Promise<GateDecision> {
    const id = askId(request);
    const askFile = join(this.#options.dir, 'asks', `${id}.json`);
    const answerFile = join(this.#options.dir, 'answers', `${id}.json`);
    if (!existsSync(askFile)) {
      writeFileSync(askFile, `${JSON.stringify({ ...request, asked_at: new Date().toISOString(), answer_with: answerFile }, null, 2)}\n`);
      this.#report(id, request, askFile);
    }
    for (;;) {
      if (existsSync(answerFile)) {
        const answer = JSON.parse(readFileSync(answerFile, 'utf8')) as Answer;
        // A supervisor that relays an answer closes its decision itself; one given here is closed here.
        const closed = `${answerFile}.closed`;
        if (answer.via === 'dashboard' && !existsSync(closed)) {
          this.#append(`resolved [at=${Math.floor(Date.now() / 1000)}] [key=${this.#key(id)}]: answered ${answer.verdict} in the crew dashboard`);
          writeFileSync(closed, '');
        }
        return decisionOf(answer, request);
      }
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(new Error('stopped'));
        const timer = setTimeout(resolve, this.#options.pollMs ?? 3_000);
        signal.addEventListener('abort', () => (clearTimeout(timer), reject(new Error('stopped'))), { once: true });
      });
    }
  }

  #key(id: string): string {
    return `${this.#options.keyPrefix ?? 'sbx'}-${id}`;
  }

  #report(id: string, request: HumanRequest, askFile: string): void {
    const question = request.question.replace(/\s+/g, ' ').trim();
    this.#append(`needs-decision [at=${Math.floor(Date.now() / 1000)}] [key=${this.#key(id)}]: sandbox firstmate gate ${request.gate} on ${request.key}: ${question} (${request.verdicts.join('/')}) details=${askFile}`);
  }

  #append(line: string): void {
    const { statusFile, notify } = this.#options;
    if (!statusFile) return;
    appendFileSync(statusFile, `${line}\n`);
    if (notify && notify.length > 0) spawn(notify[0]!, notify.slice(1), { stdio: 'ignore', detached: true }).unref();
  }
}
