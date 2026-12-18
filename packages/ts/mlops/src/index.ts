import { BindingError, type Instrumentation, type InstrumentedTarget, type PolicyObserver } from '@crewcompose/adapter';
import { langfuseExporter } from './exporters/langfuse.ts';
import { mlflowExporter } from './exporters/mlflow.ts';
import { wandbExporter } from './exporters/wandb.ts';
import { evaluate, mlopsSettings, tracker } from './tracker.ts';
import type { Evaluator, ExportedRun, ExporterFactory, MlopsExporter, RunRecord, Score } from './types.ts';

export { langfuseExporter } from './exporters/langfuse.ts';
export { mlflowExporter } from './exporters/mlflow.ts';
export { wandbExporter } from './exporters/wandb.ts';
export { MlopsExportError } from './http.ts';
export { runMetrics, runParams } from './record.ts';
export { evaluate, mlopsSettings, tracker, versionsOf, type MlopsSettings } from './tracker.ts';
export type * from './types.ts';

/** The exporters every mlops instrumentation knows, by the name an `mlops` block gives. */
export const BUILTIN_EXPORTERS: Readonly<Record<string, ExporterFactory>> = { mlflow: mlflowExporter, langfuse: langfuseExporter, wandb: wandbExporter };

export interface MlopsOptions {
  /** More exporters (or replacements), by name. */
  exporters?: Record<string, ExporterFactory> | undefined;
  /** Evaluators, by the name an `mlops` block's `evaluators` gives. */
  evaluators?: Record<string, Evaluator> | undefined;
  /** The fetch exporters use (default the global one). */
  fetch?: typeof fetch | undefined;
  /** Told when an export or an evaluator fails; a run never fails because tracking did. Default: a process warning. */
  onError?: ((error: unknown, run?: RunRecord) => void) | undefined;
}

interface Tracked {
  record: RunRecord;
  exporter: MlopsExporter;
  exported: Promise<ExportedRun | undefined>;
}

/** How many finished runs are kept for late scores. */
const KEEP = 1000;

/**
 * The mlops@1 instrumentation: each session of an agent whose file has an `mlops` block becomes
 * a run in MLflow, Langfuse or W&B, scored by the evaluators the block names. Pass it in
 * `instrumentation`; the adapter loads the default one by itself for files with an `mlops` block.
 */
export class MlopsInstrumentation implements Instrumentation {
  readonly name = 'mlops';
  readonly #exporters: Record<string, ExporterFactory>;
  readonly #evaluators: Record<string, Evaluator>;
  readonly #fetch: typeof fetch | undefined;
  readonly #onError: (error: unknown, run?: RunRecord) => void;
  readonly #runs = new Map<string, Tracked>();

  constructor(options: MlopsOptions = {}) {
    this.#exporters = { ...BUILTIN_EXPORTERS, ...options.exporters };
    this.#evaluators = { ...options.evaluators };
    this.#fetch = options.fetch;
    this.#onError = options.onError ?? ((error) => process.emitWarning(`mlops: ${(error as Error)?.message ?? String(error)}`));
  }

  /** Add an exporter by name. */
  registerExporter(name: string, factory: ExporterFactory): this {
    this.#exporters[name] = factory;
    return this;
  }

  /** Add an evaluator by name. */
  registerEvaluator(name: string, evaluator: Evaluator): this {
    this.#evaluators[name] = evaluator;
    return this;
  }

  bind(target: InstrumentedTarget): PolicyObserver | undefined {
    const settings = mlopsSettings(target);
    if (!settings) return undefined;
    const factory = this.#exporters[settings.exporter];
    if (!factory) throw new BindingError(`the mlops block of ${target.kind} "${target.name}" names exporter "${settings.exporter}", which is not registered (known: ${Object.keys(this.#exporters).join(', ')})`);
    const missing = settings.evaluators.filter((name) => !this.#evaluators[name]);
    if (missing.length > 0) throw new BindingError(`the mlops block of ${target.kind} "${target.name}" names evaluator${missing.length > 1 ? 's' : ''} ${missing.map((m) => `"${m}"`).join(', ')}, not registered`);
    const exporter = factory({ secrets: target.secrets, fetch: this.#fetch ?? globalThis.fetch });
    const evaluators = settings.evaluators.map((name): [string, Evaluator] => [name, this.#evaluators[name]!]);
    return tracker(target, settings, (record) => this.#finish(record, exporter, evaluators, settings.captureContent));
  }

  /** A finished run, by its session id (while it is kept). */
  run(id: string): RunRecord | undefined {
    return this.#runs.get(id)?.record;
  }

  /** Where a finished run went, once its export completes; undefined when it failed. */
  async exported(id: string): Promise<ExportedRun | undefined> {
    return this.#runs.get(id)?.exported;
  }

  /** Add evaluation scores to a finished run, for scores computed after it ended. */
  async score(id: string, scores: Score | Score[]): Promise<void> {
    const tracked = this.#runs.get(id);
    if (!tracked) throw new Error(`no tracked run "${id}"`);
    const exported = await tracked.exported;
    if (!exported) throw new Error(`run "${id}" was not exported, so it cannot be scored`);
    const added = Array.isArray(scores) ? scores : [scores];
    tracked.record.scores.push(...added);
    await tracked.exporter.score(tracked.record, exported, added);
  }

  /** Wait for every export in flight. */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.#runs.values()].map((t) => t.exported));
  }

  #finish(record: RunRecord, exporter: MlopsExporter, evaluators: [string, Evaluator][], captureContent: boolean): void {
    const exported = (async () => {
      record.scores.push(...(await evaluate(record, evaluators, (error) => this.#onError(error, record))));
      if (!captureContent) {
        // Evaluators saw the input and output; the backend does not unless the block asks.
        delete record.input;
        delete record.output;
      }
      try {
        return await exporter.export(record);
      } catch (error) {
        this.#onError(error, record);
        return undefined;
      }
    })();
    this.#runs.set(record.id, { record, exporter, exported });
    while (this.#runs.size > KEEP) this.#runs.delete(this.#runs.keys().next().value!);
  }
}

/** Build an mlops@1 instrumentation. */
export function mlops(options: MlopsOptions = {}): MlopsInstrumentation {
  return new MlopsInstrumentation(options);
}

let shared: MlopsInstrumentation | undefined;

/** The process's default instrumentation, which the adapter loads for files with an `mlops` block. Exports in flight finish before the process exits. */
export function instrumentation(): MlopsInstrumentation {
  if (!shared) {
    const created = new MlopsInstrumentation();
    shared = created;
    process.once('beforeExit', () => void created.flush());
  }
  return shared;
}

/** Register an evaluator with the default instrumentation, before binding agents that name it. */
export function registerEvaluator(name: string, evaluator: Evaluator): void {
  instrumentation().registerEvaluator(name, evaluator);
}

/** Register an exporter with the default instrumentation. */
export function registerExporter(name: string, factory: ExporterFactory): void {
  instrumentation().registerExporter(name, factory);
}

/** Add scores to a run the default instrumentation tracked. */
export function scoreRun(id: string, scores: Score | Score[]): Promise<void> {
  return instrumentation().score(id, scores);
}
