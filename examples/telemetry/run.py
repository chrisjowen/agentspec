"""Run the triage agent once on a scripted model, with telemetry and run tracking.

    OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 MLFLOW_TRACKING_URI=http://localhost:5000 \\
      uv run --all-packages python examples/telemetry/run.py

With no OTLP endpoint the agent runs without telemetry; MLFLOW_TRACKING_URI is required because
the file asks for MLflow tracking.
"""

import asyncio
import re
from pathlib import Path

from crewcompose import DirectoryRegistry
from crewcompose_adapter import create_agent
from crewcompose_adapter.conformance import ReferenceAdapter, ScriptedModel
from crewcompose_mlops import register_evaluator
from crewcompose_otel import shutdown

HERE = Path(__file__).parent


async def main() -> None:
    model = ScriptedModel()
    model.push(
        [
            {"tool_calls": [{"name": "search_issues", "args": {"q": "login fails"}}]},
            {"text": "bug: login fails on Safari, no duplicate found."},
        ]
    )
    register_evaluator(
        "labelled", lambda run: 1.0 if re.match(r"^(bug|feature|question|duplicate):", run.output or "") else 0.0
    )
    agent = await create_agent(
        HERE / "config.yaml",
        ReferenceAdapter(model),
        registry=DirectoryRegistry(HERE.parents[1] / "registry", default_registry="crewcompose"),
        tools={"search_issues": lambda args, context: []},
    )
    print(await agent.run("Login fails on Safari"))
    shutdown()


asyncio.run(main())
