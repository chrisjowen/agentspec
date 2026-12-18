# @crewcompose/mlops

Run tracking for Crew Compose agents and crews: the handlers of the bundled `mlops@1` extension. Each session of an agent whose file has an `mlops:` block becomes a run in MLflow, Langfuse or Weights & Biases, through the exporter the block names, with:

- its params, turns, tool calls, tokens, cost, guard denials, duration and outcome;
- its evaluation scores, from the evaluators the block names and any added later;
- which prompt and model version produced it: the prompt's content hash, its `prompt_ref` and locked integrity, the lock file's hash, the preferred models and the models the harness reported.

```yaml
mlops:
  exporter: mlflow          # mlflow, langfuse, wandb, or one you register
  experiment: issue-triage
  evaluators: [labelled]
```

The file names the exporter; the runtime holds its endpoint and credentials (`MLFLOW_TRACKING_URI` and `MLFLOW_TRACKING_TOKEN`; `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` and `LANGFUSE_HOST`; `WANDB_API_KEY`, `WANDB_ENTITY`), read through the host's `secrets` (the environment by default). The adapter loads this package by itself for files with an `mlops` block; an unknown exporter, an unregistered evaluator or a missing credential fails the bind.

```ts
import { registerEvaluator, scoreRun, mlops } from '@crewcompose/mlops';

registerEvaluator('labelled', (run) => (/^(bug|feature):/.test(run.output ?? '') ? 1 : 0));
await scoreRun(sessionId, { name: 'human', value: 0.8 });          // a score after the run

// Or build your own instance, with your exporters, evaluators and fetch:
const tracking = mlops({ exporters: { warehouse: myFactory }, evaluators: { labelled }, onError: console.error });
await createAgent('config.yaml', { adapter, instrumentation: [tracking] });
```

Each exporter is one file in `src/exporters/` and talks to its backend's HTTP API (MLflow REST, Langfuse ingestion, W&B GraphQL), so the package has no SDK dependencies. A failed export never fails a run; it is reported through `onError` (a process warning by default).
