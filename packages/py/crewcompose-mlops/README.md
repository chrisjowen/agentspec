# crewcompose-mlops

Run tracking for Crew Compose agents and crews: the handlers of the bundled `mlops@1` extension, in Python. Each session of an agent whose file has an `mlops:` block becomes a run in MLflow, Langfuse or Weights & Biases, through the exporter the block names, with the same params, metrics, scores and prompt and model versions as [`@crewcompose/mlops`](../../ts/mlops).

The file names the exporter; the runtime holds its endpoint and credentials (`MLFLOW_TRACKING_URI`, `LANGFUSE_PUBLIC_KEY`, `WANDB_API_KEY` and so on), read through the host's `secrets`. `create_agent` and `create_crew` import this package by themselves for files with an `mlops` block.

```python
from crewcompose_mlops import Score, mlops, register_evaluator, score_run

register_evaluator("labelled", lambda run: 1.0 if (run.output or "").startswith("bug:") else 0.0)
await score_run(session.id, Score("human", 0.8))  # a score after the run

# Or your own instance, with your exporters, evaluators and httpx transport:
tracking = mlops(exporters={"warehouse": WarehouseExporter}, evaluators={"labelled": labelled})
agent = await create_agent("config.yaml", adapter, instrumentation=[tracking])
```

Exports run when a session closes, and `close()` waits for them, so a short script does not lose its last run. A failed export never fails a run; it is reported through `on_error` (a warning by default). Each exporter is one module in `crewcompose_mlops/exporters/` over its backend's HTTP API, with `httpx` as the only dependency.
