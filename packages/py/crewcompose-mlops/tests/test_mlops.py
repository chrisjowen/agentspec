import base64
import hashlib
import json
import re
from pathlib import Path

import httpx
import pytest

from crewcompose import create_lock, parse_yaml, serialize_lock
from crewcompose_adapter import BindingError, create_agent, default_instrumentation
from crewcompose_mlops import (
    ExportedRun,
    ExporterContext,
    MlopsInstrumentation,
    RunRecord,
    RunVersions,
    Score,
    WandbExporter,
    mlops,
)
from mlops_helpers import REGISTRY, Backend, UsageAdapter, write

PROMPT = "You review pull requests.\n"
SCRIPT = [{"text": "Looks good to me."}]


def sha256(text: str) -> str:
    return "sha256-" + hashlib.sha256(text.encode()).hexdigest()


def basic(user: str, password: str) -> str:
    return "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()


def locked(tmp_path: Path, block: str) -> Path:
    """Write the agent and its lock, as `crewcompose lock` would."""
    text = f"""spec: agent/v1
name: reviewer
version: 2.1.0
extensions: [mlops@1]
prompt_ref: file:./prompt.md
model: {{ prefer: [claude-opus], reasoning: high }}
params:
  repo: {{ type: string }}
mlops:
{block}
"""
    path = write(tmp_path, {"config.yaml": text, "prompt.md": PROMPT})
    result = create_lock(parse_yaml(text).value, base_dir=tmp_path, registry=REGISTRY)
    (tmp_path / "config.lock").write_text(serialize_lock(result.lock))
    return path


async def run_once(path: Path, instrumentation: MlopsInstrumentation, secrets: dict[str, str] | None = None) -> str:
    agent = await create_agent(
        path, UsageAdapter(SCRIPT), registry=REGISTRY, instrumentation=[instrumentation], secrets=(secrets or {}).get
    )
    session = await agent.start_session({"repo": "acme/api"})
    await session.turn("Review PR 7")
    await session.close()
    return session.id


def mlflow_backend() -> Backend:
    created: list[str] = []

    def route(r: dict) -> tuple[int, dict]:
        if "experiments/get-by-name" in r["url"]:
            return (
                (200, {"experiment": {"experiment_id": "7"}})
                if created
                else (404, {"error_code": "RESOURCE_DOES_NOT_EXIST"})
            )
        if r["url"].endswith("experiments/create"):
            created.append("7")
            return 200, {"experiment_id": "7"}
        if r["url"].endswith("runs/create"):
            return 200, {"run": {"info": {"run_id": "run-abc"}}}
        return 200, {}

    return Backend(route)


async def test_records_a_run_in_mlflow_with_versions_metrics_and_scores(tmp_path: Path) -> None:
    path = locked(
        tmp_path,
        "  exporter: mlflow\n  experiment: pr-evals\n  tags: { team: platform }\n  evaluators: [brevity]\n  capture_content: true",
    )
    backend = mlflow_backend()
    t = mlops(
        transport=backend.transport,
        evaluators={
            "brevity": lambda run: Score("brevity", 1.0 if len(run.output or "") < 50 else 0.0, "short enough")
        },
    )
    run_id = await run_once(path, t, {"MLFLOW_TRACKING_URI": "http://mlflow.test/", "MLFLOW_TRACKING_TOKEN": "tok"})

    assert all(r["headers"]["authorization"] == "Bearer tok" for r in backend.requests)
    assert next(r for r in backend.requests if r["url"].endswith("experiments/create"))["body"] == {"name": "pr-evals"}
    created = next(r for r in backend.requests if r["url"].endswith("runs/create"))["body"]
    tags = {t["key"]: t["value"] for t in created["tags"]}
    assert tags["team"] == "platform"
    assert tags["crewcompose.session.id"] == run_id
    assert tags["crewcompose.output"] == "Looks good to me."

    batches = [r["body"] for r in backend.requests if r["url"].endswith("runs/log-batch")]
    params = {p["key"]: p["value"] for b in batches for p in b.get("params", [])}
    lock_text = (tmp_path / "config.lock").read_text()
    assert params["param.repo"] == "acme/api"
    assert params["agent.version"] == "2.1.0"
    assert params["prompt.sha256"] == sha256(PROMPT)
    assert params["prompt.ref"] == "file:./prompt.md"
    assert params["prompt.integrity"] == json.loads(lock_text)["references"]["file:./prompt.md"]["integrity"]
    assert params["lock.sha256"] == sha256(lock_text)
    assert params["model.prefer"] == "claude-opus"
    assert params["model.reasoning"] == "high"
    assert params["model.used"] == "claude-test-1"
    metrics = {m["key"]: m["value"] for b in batches for m in b.get("metrics", [])}
    assert metrics["turns"] == 1
    assert metrics["input_tokens"] == 12
    assert metrics["cost_usd"] == 0.01
    assert metrics["score.brevity"] == 1.0
    assert backend.requests[-1]["body"]["status"] == "FINISHED"
    assert await t.exported(run_id) == ExportedRun("run-abc", "http://mlflow.test/#/experiments/7/runs/run-abc")

    await t.score(run_id, Score("human", 0.5))
    assert [(m["key"], m["value"]) for m in backend.requests[-1]["body"]["metrics"]] == [("score.human", 0.5)]
    assert [s.name for s in t.run(run_id).scores] == ["brevity", "human"]


async def test_records_a_run_in_langfuse(tmp_path: Path) -> None:
    backend = Backend(lambda r: (207, {"successes": [], "errors": []}))
    # The evaluator sees the output even though the block does not export it.
    t = mlops(
        transport=backend.transport, evaluators={"one": lambda run: 1.0 if run.output == "Looks good to me." else 0.0}
    )
    run_id = await run_once(
        locked(tmp_path, "  exporter: langfuse\n  evaluators: [one]"),
        t,
        {"LANGFUSE_PUBLIC_KEY": "pk", "LANGFUSE_SECRET_KEY": "sk", "LANGFUSE_HOST": "http://langfuse.test"},
    )
    [request] = backend.requests
    assert request["url"] == "http://langfuse.test/api/public/ingestion"
    assert request["headers"]["authorization"] == basic("pk", "sk")
    batch = request["body"]["batch"]
    assert [e["type"] for e in batch] == ["trace-create", "generation-create", "score-create"]
    trace, generation, score = (e["body"] for e in batch)
    assert trace["id"] == run_id
    assert trace["release"] == sha256(PROMPT)
    assert trace["metadata"]["params"]["prompt.ref"] == "file:./prompt.md"
    assert "input" not in trace
    assert "output" not in trace
    assert generation["usageDetails"] == {"input": 12, "output": 5}
    assert (score["traceId"], score["name"], score["value"], score["dataType"]) == (run_id, "one", 1.0, "NUMERIC")


async def test_records_a_run_in_wandb(tmp_path: Path) -> None:
    backend = Backend(
        lambda r: (
            200,
            {
                "data": {
                    "upsertBucket": {
                        "bucket": {"id": "b1", "project": {"name": "agent-evals", "entity": {"name": "acme"}}}
                    }
                }
            },
        )
    )
    t = mlops(transport=backend.transport)
    run_id = await run_once(
        locked(tmp_path, "  exporter: wandb\n  experiment: agent-evals"), t, {"WANDB_API_KEY": "key"}
    )
    [request] = backend.requests
    assert request["url"] == "https://api.wandb.ai/graphql"
    assert request["headers"]["authorization"] == basic("api", "key")
    variables = request["body"]["variables"]
    assert variables["project"] == "agent-evals"
    assert variables["state"] == "finished"
    assert json.loads(variables["config"])["prompt.sha256"]["value"] == sha256(PROMPT)
    assert json.loads(variables["summaryMetrics"])["output_tokens"] == 5
    exported = await t.exported(run_id)
    assert exported.url == f"https://wandb.ai/acme/agent-evals/runs/{exported.id}"
    await t.score(run_id, Score("judge", 0.8))
    assert json.loads(backend.requests[-1]["body"]["variables"]["summaryMetrics"])["score.judge"] == 0.8


async def test_sanitizes_wandb_run_ids_without_letting_distinct_session_ids_collide() -> None:
    backend = Backend(
        lambda r: (
            200,
            {"data": {"upsertBucket": {"bucket": {"id": "b1", "project": {"name": "p", "entity": {"name": "acme"}}}}}},
        )
    )
    context = ExporterContext(
        lambda name: "key" if name == "WANDB_API_KEY" else None, lambda: httpx.AsyncClient(transport=backend.transport)
    )
    exporter = WandbExporter(context)
    base = {
        "name": "r",
        "agent": "reviewer",
        "experiment": "p",
        "started_at": 0.0,
        "ended_at": 0.0,
        "versions": RunVersions(prompt_sha256="x"),
    }
    # A crew member session id ("<run>:<member>") and an unrelated id that already looks sanitized
    # collide under naive `-` substitution; the exporter must not upsert them into the same bucket.
    from_crew_member = await exporter.export(RunRecord(id="abc:def", **base))
    literal = await exporter.export(RunRecord(id="abc-def", **base))
    assert from_crew_member.id != literal.id
    assert literal.id == "abc-def", "an id that needs no sanitizing is unchanged"
    assert re.fullmatch(r"abc-def-[0-9a-f]{8}", from_crew_member.id), (
        "a sanitized id keeps a hash suffix of the original so it stays unique"
    )


async def test_refuses_unknown_exporters_evaluators_and_missing_credentials(tmp_path: Path) -> None:
    t = mlops()
    with pytest.raises(BindingError, match='exporter "neptune", which is not registered'):
        await run_once(locked(tmp_path, "  exporter: neptune"), t)
    with pytest.raises(BindingError, match="evaluator 'nope'"):
        await run_once(
            locked(tmp_path, "  exporter: mlflow\n  evaluators: [nope]"), t, {"MLFLOW_TRACKING_URI": "http://x"}
        )
    with pytest.raises(BindingError, match="needs MLFLOW_TRACKING_URI"):
        await run_once(locked(tmp_path, "  exporter: mlflow"), t)


async def test_never_fails_a_run_because_tracking_failed(tmp_path: Path) -> None:
    errors: list[str] = []
    t = mlops(
        transport=Backend(lambda r: (500, {"message": "down"})).transport,
        on_error=lambda error, run: errors.append(str(error)),
    )
    run_id = await run_once(
        locked(tmp_path, "  exporter: langfuse"), t, {"LANGFUSE_PUBLIC_KEY": "pk", "LANGFUSE_SECRET_KEY": "sk"}
    )
    assert await t.exported(run_id) is None
    assert "langfuse: HTTP 500" in errors[0]


async def test_takes_host_registered_exporters(tmp_path: Path) -> None:
    seen: list[RunRecord] = []

    class Memory:
        name = "memory"

        def __init__(self, context) -> None:
            pass

        async def export(self, run: RunRecord) -> ExportedRun:
            seen.append(run)
            return ExportedRun(run.id)

        async def score(self, run, exported, scores) -> None:
            pass

    t = mlops(exporters={"memory": Memory})
    run_id = await run_once(locked(tmp_path, "  exporter: memory\n  params: false"), t)
    assert seen[0].id == run_id
    assert seen[0].params == {}
    assert seen[0].status == "finished"


def test_is_loaded_by_default_for_files_with_an_mlops_block() -> None:
    found = default_instrumentation([{"mlops": {"exporter": "mlflow"}}], {})
    assert len(found) == 1
    assert isinstance(found[0], MlopsInstrumentation)
    assert default_instrumentation([{}], {}) == []
