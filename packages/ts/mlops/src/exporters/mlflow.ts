import { basic, MlopsExportError, required, sendJson } from '../http.ts';
import { runMetrics, runParams } from '../record.ts';
import type { ExportedRun, ExporterContext, ExporterFactory, MlopsExporter, RunRecord, Score } from '../types.ts';

const STATUS = { finished: 'FINISHED', failed: 'FAILED', denied: 'KILLED' } as const;

/**
 * Runs to an MLflow tracking server over its REST API: one MLflow run per agent run in the
 * experiment the block names, with params, metrics (`score.<name>` for scores) and tags.
 * Reads MLFLOW_TRACKING_URI, and MLFLOW_TRACKING_TOKEN or MLFLOW_TRACKING_USERNAME and
 * MLFLOW_TRACKING_PASSWORD when the server needs them.
 */
export const mlflowExporter: ExporterFactory = (context: ExporterContext): MlopsExporter => {
  const base = required(context, 'mlflow', 'MLFLOW_TRACKING_URI').replace(/\/+$/, '');
  const token = context.secrets('MLFLOW_TRACKING_TOKEN');
  const user = context.secrets('MLFLOW_TRACKING_USERNAME');
  const password = context.secrets('MLFLOW_TRACKING_PASSWORD');
  const auth: Record<string, string> = token ? { authorization: `Bearer ${token}` } : user && password ? { authorization: basic(user, password) } : {};
  const post = (path: string, body: unknown) => sendJson(context, 'mlflow', `${base}/api/2.0/mlflow/${path}`, body, auth);
  const experiments = new Map<string, Promise<string>>();

  async function find(name: string): Promise<string | undefined> {
    const response = await context.fetch(`${base}/api/2.0/mlflow/experiments/get-by-name?experiment_name=${encodeURIComponent(name)}`, { headers: auth });
    const text = await response.text();
    if (response.status === 404) return undefined;
    if (!response.ok) throw new MlopsExportError('mlflow', response.status, text);
    return String(JSON.parse(text).experiment.experiment_id);
  }

  function experiment(name: string): Promise<string> {
    let id = experiments.get(name);
    if (!id) {
      id = (async () => {
        const found = await find(name);
        if (found) return found;
        try {
          return String((await post('experiments/create', { name })).experiment_id);
        } catch (error) {
          // Another process created it first.
          const again = await find(name);
          if (again) return again;
          throw error;
        }
      })();
      id.catch(() => experiments.delete(name));
      experiments.set(name, id);
    }
    return id;
  }

  async function logMetrics(runId: string, metrics: Record<string, number>, at: number): Promise<void> {
    const entries = Object.entries(metrics).map(([key, value]) => ({ key, value, timestamp: Math.round(at), step: 0 }));
    for (let i = 0; i < entries.length; i += 1000) await post('runs/log-batch', { run_id: runId, metrics: entries.slice(i, i + 1000) });
  }

  return {
    name: 'mlflow',
    async export(run: RunRecord): Promise<ExportedRun> {
      const experimentId = await experiment(run.experiment);
      const tags: Record<string, string> = {
        ...run.tags,
        'mlflow.runName': run.name,
        'crewcompose.agent': run.agent,
        'crewcompose.session.id': run.id,
        'crewcompose.status': run.status,
        ...(run.parent !== undefined ? { 'crewcompose.parent': run.parent } : {}),
        ...(run.input !== undefined ? { 'crewcompose.input': run.input.slice(0, 5000) } : {}),
        ...(run.output !== undefined ? { 'crewcompose.output': run.output.slice(0, 5000) } : {}),
      };
      const created = await post('runs/create', {
        experiment_id: experimentId,
        run_name: run.name,
        start_time: Math.round(run.startedAt),
        tags: Object.entries(tags).map(([key, value]) => ({ key, value })),
      });
      const runId = String(created.run.info.run_id);
      const params = Object.entries(runParams(run)).map(([key, value]) => ({ key, value }));
      for (let i = 0; i < params.length; i += 100) await post('runs/log-batch', { run_id: runId, params: params.slice(i, i + 100) });
      await logMetrics(runId, runMetrics(run), run.endedAt);
      await post('runs/update', { run_id: runId, status: STATUS[run.status], end_time: Math.round(run.endedAt) });
      return { id: runId, url: `${base}/#/experiments/${experimentId}/runs/${runId}` };
    },
    async score(_run: RunRecord, exported: ExportedRun, scores: Score[]): Promise<void> {
      await logMetrics(exported.id, Object.fromEntries(scores.map((s) => [`score.${s.name}`, s.value])), Date.now());
    },
  };
};
