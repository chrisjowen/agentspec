/** One evaluation score: a named number, optionally with why. */
export interface Score {
  name: string;
  value: number;
  comment?: string;
}

/** Which prompt and model produced a run. Hashes are `sha256-<hex>`, as in lock files. */
export interface RunVersions {
  /** The agent file's own `version`. */
  agent?: string;
  /** The prompt template's content hash, and its `prompt_ref` and locked integrity when it has one. */
  prompt: { sha256: string; ref?: string; integrity?: string };
  /** The hash of the lock file the agent's parts were held to. */
  lock?: string;
  /** What the file asked for, and the models the harness reported answering. */
  model: { prefer?: string[]; reasoning?: string; used: string[] };
}

/** What a run used. */
export interface RunMetrics {
  turns: number;
  tool_calls: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  guard_denials: number;
  duration_s: number;
}

/** One finished run, as every exporter receives it. */
export interface RunRecord {
  /** The session's id (a crew member's is `<crew run>:<member>`). */
  id: string;
  name: string;
  agent: string;
  /** The MLflow experiment, W&B project or Langfuse tag. */
  experiment: string;
  /** The crew run or parent session this run belongs to. */
  parent?: string;
  startedAt: number;
  endedAt: number;
  /** `finished`; `failed` when a crew run failed; `denied` when a guard ended or refused the session. */
  status: 'finished' | 'failed' | 'denied';
  params: Record<string, unknown>;
  tags: Record<string, string>;
  versions: RunVersions;
  metrics: RunMetrics;
  scores: Score[];
  /** The first input and the last output. Evaluators always see them; exporters only when the block captures content. */
  input?: string;
  output?: string;
}

/** The backend's handle for an exported run, kept so later scores reach it. */
export interface ExportedRun {
  /** The backend's id for the run (an MLflow run id, a Langfuse trace id, a W&B run id). */
  id: string;
  /** Where the run can be seen, when the backend has a page for it. */
  url?: string;
}

/** Sends runs to one tracking backend. */
export interface MlopsExporter {
  readonly name: string;
  /** Record a finished run with its scores. */
  export(run: RunRecord): Promise<ExportedRun>;
  /** Add scores to a run exported before. */
  score(run: RunRecord, exported: ExportedRun, scores: Score[]): Promise<void>;
}

/** What an exporter is built from: the host's secrets (its endpoint and credentials) and a fetch. */
export interface ExporterContext {
  secrets: (name: string) => string | undefined;
  fetch: typeof fetch;
}

/** Builds an exporter for a bound agent. Throws when a credential it needs is missing. */
export type ExporterFactory = (context: ExporterContext) => MlopsExporter;

/** Scores a finished run. Registered by name; an `mlops` block's `evaluators` names the ones to run. */
export type Evaluator = (run: RunRecord) => number | Score | Score[] | Promise<number | Score | Score[]>;
