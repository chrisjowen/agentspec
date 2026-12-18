import type { PolicyTrace, WirePart } from '@crewcompose/adapter';
import type { RegistryResolver } from 'crewcompose';
import type { Catalogue } from './catalogue.ts';
import type { AdapterFactory, HarnessId } from './harness.ts';
import type { KestEntryView } from './kest.ts';
import type { Ledger } from './ledger.ts';
import type { MeteringProxy } from './proxy.ts';

/** One problem shown in the editor: a validator diagnostic, a sandbox refusal or a harness refusal. */
export interface Problem {
  /** The file it is in, relative to the file set. */
  file: string;
  code: string;
  pointer: string;
  message: string;
  line?: number;
  column?: number;
}

/** What `check` (and a refused `create`) answers. */
export interface CheckResult {
  ok: boolean;
  kind: 'agent' | 'crew' | undefined;
  /** `invalid`: the validator; `sandbox`: the playground will not run it; `harness`: the harness refused it at load time. */
  stage?: 'invalid' | 'sandbox' | 'harness';
  problems: Problem[];
  /** The model each agent runs on, by agent (member) name. */
  bindings: { agent: string; model: string; family: string }[];
  /** Crew limits the playground lowered. */
  clamped: string[];
  /** The entry's catalogue metadata (title, tags, starter prompts…), once the file has loaded. Presentation only. */
  catalogue?: Catalogue;
}

/** A request to run (or check) a file set on a harness. */
export interface RunRequest {
  files: unknown;
  entry: unknown;
  harness: HarnessId;
  /** A model for every agent; otherwise each follows its own `model.prefer`. */
  model?: string | undefined;
  /** The locale to show catalogue strings (title, starter prompts) in; otherwise the metadata's `default_locale`. */
  locale?: string | undefined;
}

/** What a turn streams to the browser, one JSON object per line. */
export type StreamEvent =
  | { type: 'event'; at: number; agent: string; session: string; name: string; tool?: string; mcp?: string; from?: string; to?: string; data: unknown; guards: PolicyTrace['guards']; approval?: PolicyTrace['approval']; decision: PolicyTrace['decision']; hooks: PolicyTrace['hooks'] }
  | { type: 'ask'; at: number; id: string; agent: string; name: string; tool?: string; data: unknown; handlers: string[]; reasons: string[] }
  | { type: 'model'; at: number; model: string; inputTokens: number; outputTokens: number; costUsd: number; search?: boolean; sessionUsd: number }
  | { type: 'sandbox'; at: number; tool: string; reason: string }
  | ({ type: 'kest'; at: number } & KestEntryView)
  | { type: 'kest-lineage'; at: number; lineage: string; entries: number; chainTip: string; trust: number; taints: string[]; signer: string; verified: boolean; error?: string }
  /**
   * The turn's answer. `parts` (wire form, base64 `data`) only when the reply carries files. `event`
   * says what stopped it: `before_turn`, `before_response`, or `io` (status `refused`: a part outside
   * `io.input`; status `withheld`: a part outside `io.output`).
   */
  | { type: 'reply'; at: number; status: string; text: string; parts?: WirePart[]; event?: string; reason?: string; decision?: string; votes?: Record<string, string | null>; ended?: boolean; output?: unknown; uiWithheld?: string; errors?: string[] }
  /** A ui@1 tree, passed through unchanged, before the reply that carries it. `member` for a crew member's. */
  | { type: 'ui'; at: number; agent: string; member?: string; id: string; library: string; payload: unknown; fallback?: string; fallbackType?: string }
  | { type: 'error'; at: number; message: string }
  | { type: 'done'; at: number; sessionUsd: number };

export interface ServiceOptions {
  proxy: MeteringProxy;
  ledger: Ledger;
  registry: RegistryResolver;
  /** examples/handlers.yaml: the handler catalogue files are checked against. */
  handlersPath: string;
  adapters: AdapterFactory;
  /** Where session files and harness scratch directories go. */
  workRoot: string;
  maxSessions?: number;
  maxActiveTurns?: number;
  idleMs?: number;
  /** How long an `ask` waits for the visitor before it declines. */
  askTimeoutMs?: number;
  /** The `crewcompose-kest` command. Without it, files that use Kest are refused. */
  kestCommand?: string | undefined;
  /** Sessions with a Kest sidecar running at once (default 4). */
  maxKestSessions?: number;
  /** For the web search tool's calls to the proxy (tests swap it). */
  fetch?: typeof fetch;
  now?: () => number;
}
