import type { RunRecord } from './types.ts';
import { flatten } from './http.ts';

/** A run's params and versions as flat string params: `param.<name>`, then `agent.version`, `prompt.sha256` and so on. */
export function runParams(run: RunRecord, max = 6000): Record<string, string> {
  const { versions } = run;
  return {
    ...flatten(run.params, 'param.', max),
    ...flatten(
      {
        'agent.version': versions.agent,
        'prompt.sha256': versions.prompt.sha256,
        'prompt.ref': versions.prompt.ref,
        'prompt.integrity': versions.prompt.integrity,
        'lock.sha256': versions.lock,
        'model.prefer': versions.model.prefer?.join(','),
        'model.reasoning': versions.model.reasoning,
        'model.used': versions.model.used.length > 0 ? versions.model.used.join(',') : undefined,
      },
      '',
      max,
    ),
  };
}

/** A run's metrics and scores as one flat map; scores are `score.<name>`. */
export function runMetrics(run: RunRecord, scores = run.scores): Record<string, number> {
  const result: Record<string, number> = { ...run.metrics };
  for (const score of scores) result[`score.${score.name}`] = score.value;
  return result;
}
