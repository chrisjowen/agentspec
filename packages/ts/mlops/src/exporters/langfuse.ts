import { randomUUID } from 'node:crypto';
import { basic, MlopsExportError, required, sendJson } from '../http.ts';
import { runParams } from '../record.ts';
import type { ExportedRun, ExporterContext, ExporterFactory, MlopsExporter, RunRecord, Score } from '../types.ts';

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Runs to Langfuse through its ingestion API: a trace per run (its params, versions and
 * metrics as metadata, the experiment and tags as trace tags, the crew run as the session),
 * a generation with the run's tokens and cost, and a score per evaluation score.
 * Reads LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY and LANGFUSE_HOST (or LANGFUSE_BASE_URL;
 * default https://cloud.langfuse.com).
 */
export const langfuseExporter: ExporterFactory = (context: ExporterContext): MlopsExporter => {
  const base = (context.secrets('LANGFUSE_HOST') || context.secrets('LANGFUSE_BASE_URL') || 'https://cloud.langfuse.com').replace(/\/+$/, '');
  const auth = { authorization: basic(required(context, 'langfuse', 'LANGFUSE_PUBLIC_KEY'), required(context, 'langfuse', 'LANGFUSE_SECRET_KEY')) };

  async function ingest(batch: { type: string; body: Record<string, unknown> }[]): Promise<void> {
    const events = batch.map((event) => ({ id: randomUUID(), timestamp: new Date().toISOString(), ...event }));
    const result = await sendJson(context, 'langfuse', `${base}/api/public/ingestion`, { batch: events }, auth);
    const errors = Array.isArray(result?.errors) ? result.errors : [];
    if (errors.length > 0) throw new MlopsExportError('langfuse', Number(errors[0].status) || 400, JSON.stringify(errors[0]));
  }

  const scoreEvents = (traceId: string, scores: Score[]) =>
    scores.map((s) => ({ type: 'score-create', body: { id: `${traceId}:${s.name}`, traceId, name: s.name, value: s.value, dataType: 'NUMERIC', ...(s.comment !== undefined ? { comment: s.comment } : {}) } }));

  return {
    name: 'langfuse',
    async export(run: RunRecord): Promise<ExportedRun> {
      const traceId = run.id;
      const model = run.versions.model.used[0] ?? run.versions.model.prefer?.[0];
      const batch: { type: string; body: Record<string, unknown> }[] = [
        {
          type: 'trace-create',
          body: {
            id: traceId,
            timestamp: iso(run.startedAt),
            name: run.name,
            ...(run.parent !== undefined ? { sessionId: run.parent } : {}),
            ...(run.input !== undefined ? { input: run.input } : {}),
            ...(run.output !== undefined ? { output: run.output } : {}),
            ...(run.versions.agent !== undefined ? { version: run.versions.agent } : {}),
            release: run.versions.prompt.sha256,
            tags: [run.experiment, ...Object.entries(run.tags).map(([k, v]) => `${k}:${v}`)],
            metadata: { agent: run.agent, status: run.status, params: runParams(run), metrics: run.metrics },
          },
        },
      ];
      if (run.metrics.input_tokens + run.metrics.output_tokens > 0 || run.metrics.cost_usd > 0) {
        batch.push({
          type: 'generation-create',
          body: {
            id: `${traceId}:model`,
            traceId,
            name: 'model',
            startTime: iso(run.startedAt),
            endTime: iso(run.endedAt),
            ...(model !== undefined ? { model } : {}),
            usageDetails: { input: run.metrics.input_tokens, output: run.metrics.output_tokens },
            costDetails: { total: run.metrics.cost_usd },
          },
        });
      }
      batch.push(...scoreEvents(traceId, run.scores));
      await ingest(batch);
      return { id: traceId };
    },
    async score(_run: RunRecord, exported: ExportedRun, scores: Score[]): Promise<void> {
      await ingest(scoreEvents(exported.id, scores));
    },
  };
};
