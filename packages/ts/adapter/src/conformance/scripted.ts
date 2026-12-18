import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HarnessAdapter } from '../adapter.ts';
import type { ModelErrorClass } from '../fallback.ts';
import { partsFromJson, type Part, type WirePart } from '../media.ts';

export interface ScriptedToolCall {
  name: string;
  /** The MCP server key, for MCP tools; the fake maps it to the harness's tool name. */
  mcp?: string;
  args: Record<string, unknown>;
}

/** One model response: final text, final message parts (with files, base64 `data`), tool calls, or a failure of the given class. `usage` is what the call reports. */
export interface ScriptStep {
  text?: string;
  parts?: WirePart[];
  tool_calls?: ScriptedToolCall[];
  error?: ModelErrorClass;
  usage?: { input?: number; output?: number; cost_usd?: number };
}

/** A model family the fake serves (a scenario's `models:`): its context window, and whether it can call tools. */
export interface ScriptedFamily {
  context_window?: number;
  tools?: boolean;
}

/** A final step's response as message parts: its `parts`, or its text. */
export function stepParts(step: ScriptStep): Part[] {
  return step.parts ? partsFromJson(step.parts) : [{ type: 'text', text: step.text ?? '' }];
}

/**
 * The fake model backend every adapter's conformance test wires in. Responses come
 * from the scenario's script, in order, shared across the session and its sub-agents.
 */
export class ScriptedModel {
  readonly #steps: ScriptStep[] = [];
  #ids = 0;
  /** Number of model calls answered. */
  calls = 0;
  /** Tool result texts delivered to the model. */
  readonly seen: string[] = [];
  /** System prompts the model was given. */
  readonly systemPrompts: string[] = [];
  /** Prior exchanges a resumed session's model was given as messages (each input, then its output). */
  readonly history: string[] = [];
  /** Skills the harness made visible to the model. */
  readonly skills = new Set<string>();
  /** The families the fake serves, when a scenario names them (`models:`); otherwise it serves any family. */
  families: Record<string, ScriptedFamily> | undefined;
  /** The history each model call was sent, as texts, for harnesses that report it. */
  readonly contexts: string[][] = [];
  /** Media types of the files the model was shown: in a turn, or in a tool result. */
  readonly media: string[] = [];

  push(steps: ScriptStep[]): void {
    this.#steps.push(...steps);
  }

  /** The next response. An exhausted script answers with a marker text. */
  next(): ScriptStep {
    this.calls++;
    return this.#steps.shift() ?? { text: '[script exhausted]' };
  }

  get pending(): number {
    return this.#steps.length;
  }

  /** A fresh tool call id. */
  id(): string {
    return `call_${++this.#ids}`;
  }

  sawToolResult(text: string): void {
    this.seen.push(text);
  }

  sawSystemPrompt(text: string): void {
    if (!this.systemPrompts.includes(text)) this.systemPrompts.push(text);
  }

  /** A harness seeded a session's model with a prior exchange. */
  sawHistory(input: string, output: string): void {
    this.history.push(input, output);
  }

  sawSkill(name: string): void {
    this.skills.add(name);
  }

  sawContext(texts: string[]): void {
    this.contexts.push(texts);
  }

  sawMedia(mediaType: string): void {
    this.media.push(mediaType);
  }
}

export interface ConformanceTarget {
  /** Shown in test names. */
  name: string;
  /** Build the adapter under test around the fake model. */
  adapter(model: ScriptedModel): HarnessAdapter;
  /** Scenarios to skip, by file name without extension, with the reason. */
  skip?: Record<string, string>;
  /** Override the scenarios directory (default: the repository's conformance/scenarios). */
  scenariosDir?: string;
  /** Per-scenario timeout in milliseconds (default 60s). */
  timeout?: number;
}

const HERE = dirname(fileURLToPath(import.meta.url));
/** The repository's conformance directory. */
export const CONFORMANCE_DIR = resolve(HERE, '../../../../../conformance');

/** The fake remote agent (fixtures/a2a-server.mjs), started for a scenario. */
export interface FakeRemote {
  /** Its base URL; the agent card is at `<url>/.well-known/agent-card.json`. */
  url: string;
  /** What it was sent so far; `files` are the media types of the file parts a message carried. */
  received(): Promise<{ method: string; text: string; auth: string | null; contextId: string; files?: string[] }[]>;
  stop(): void;
}

/** Start the fake A2A/HTTP remote agent on a free local port. */
export async function startFakeRemote(): Promise<FakeRemote> {
  const child = spawn(process.execPath, [join(CONFORMANCE_DIR, 'fixtures', 'a2a-server.mjs')], { stdio: ['ignore', 'pipe', 'inherit'] });
  const url = await new Promise<string>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`the fake remote agent exited (${code})`)));
    createInterface({ input: child.stdout }).once('line', (line) => resolve(line.replace(/^ready /, '').trim()));
  });
  return {
    url,
    received: async () => (await (await fetch(`${url}/_received`)).json()) as never,
    stop: () => child.kill(),
  };
}

/** `text` as a literal in a regular expression. */
export function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
