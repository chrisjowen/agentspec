import { createHash } from 'node:crypto';
import { basic, MlopsExportError, required, sendJson } from '../http.ts';
import { runMetrics, runParams } from '../record.ts';
import type { ExportedRun, ExporterContext, ExporterFactory, MlopsExporter, RunRecord, Score } from '../types.ts';

const UPSERT = `mutation UpsertBucket($name: String, $project: String, $entity: String, $groupName: String, $displayName: String, $notes: String, $config: JSONString, $jobType: String, $state: String, $tags: [String!], $summaryMetrics: JSONString) {
  upsertBucket(input: { name: $name, modelName: $project, entityName: $entity, groupName: $groupName, displayName: $displayName, notes: $notes, config: $config, jobType: $jobType, state: $state, tags: $tags, summaryMetrics: $summaryMetrics }) {
    bucket { id name project { name entity { name } } }
  }
}`;

/**
 * A W&B run id: letters, digits, `-` and `_`. Sanitizing can map distinct ids onto the same
 * name (e.g. the `:` in a crew member session id `"<run>:<member>"` becomes `-`), so a short
 * hash of the original id is appended whenever sanitizing changed it, to keep names collision-free.
 */
function runName(id: string): string {
  const sanitized = id.replace(/[^A-Za-z0-9_-]+/g, '-');
  if (sanitized === id) return sanitized.slice(0, 128);
  const suffix = createHash('sha256').update(id).digest('hex').slice(0, 8);
  return `${sanitized.slice(0, 128 - suffix.length - 1)}-${suffix}`;
}

/**
 * Runs to Weights & Biases through its public GraphQL API: a W&B run per agent run in the
 * project the block names (its `experiment`), with params and versions as the run's config,
 * metrics and scores as its summary, and the crew run as its group. Reads WANDB_API_KEY, and
 * WANDB_ENTITY and WANDB_BASE_URL (default https://api.wandb.ai) when set.
 */
export const wandbExporter: ExporterFactory = (context: ExporterContext): MlopsExporter => {
  const base = (context.secrets('WANDB_BASE_URL') || 'https://api.wandb.ai').replace(/\/+$/, '');
  const auth = { authorization: basic('api', required(context, 'wandb', 'WANDB_API_KEY')) };
  const entity = context.secrets('WANDB_ENTITY');

  async function upsert(variables: Record<string, unknown>): Promise<any> {
    const result = await sendJson(context, 'wandb', `${base}/graphql`, { query: UPSERT, variables: { ...(entity ? { entity } : {}), ...variables } }, auth);
    if (Array.isArray(result?.errors) && result.errors.length > 0) throw new MlopsExportError('wandb', 400, JSON.stringify(result.errors[0]));
    return result.data.upsertBucket.bucket;
  }

  return {
    name: 'wandb',
    async export(run: RunRecord): Promise<ExportedRun> {
      const name = runName(run.id);
      const config = Object.fromEntries(Object.entries(runParams(run)).map(([key, value]) => [key, { value, desc: null }]));
      const bucket = await upsert({
        name,
        project: run.experiment,
        displayName: run.name,
        ...(run.parent !== undefined ? { groupName: runName(run.parent) } : {}),
        ...(run.output !== undefined ? { notes: run.output.slice(0, 5000) } : {}),
        jobType: 'agent',
        state: run.status === 'finished' ? 'finished' : 'failed',
        tags: Object.entries(run.tags).map(([k, v]) => `${k}:${v}`.slice(0, 64)),
        config: JSON.stringify(config),
        summaryMetrics: JSON.stringify(runMetrics(run)),
      });
      const owner = bucket?.project?.entity?.name ?? entity;
      return { id: name, ...(owner ? { url: `https://wandb.ai/${owner}/${run.experiment}/runs/${name}` } : {}) };
    },
    async score(run: RunRecord, exported: ExportedRun, _scores: Score[]): Promise<void> {
      // The summary is replaced whole, so send every metric and score the run has so far.
      await upsert({ name: exported.id, project: run.experiment, summaryMetrics: JSON.stringify(runMetrics(run)) });
    },
  };
};
