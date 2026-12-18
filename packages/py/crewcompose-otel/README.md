# crewcompose-otel

OpenTelemetry traces, metrics and logs for Crew Compose agents and crews: the handlers of the bundled `otel@1` extension, in Python. The same spans, attributes, metrics and logs as [`@crewcompose/otel`](../../ts/otel), by the OpenTelemetry [GenAI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/).

## On by default

```sh
pip install crewcompose-otel              # OTLP over HTTP
pip install "crewcompose-otel[grpc]"      # and over gRPC
export OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
```

`create_agent` and `create_crew` import this package by themselves whenever an endpoint is configured (by the standard `OTEL_EXPORTER_OTLP_*` variables or an `otel` block's `endpoint`) and attach it to everything they bind. With no endpoint nothing is imported. `OTEL_SDK_DISABLED=true` or `instrumentation=False` turns it off. The Python OTLP exporters speak protobuf only, so `protocol: http/json` is sent as protobuf, which every OTLP/HTTP receiver accepts.

## From code

```python
from crewcompose_adapter import create_agent
from crewcompose_otel import Providers, otel, shutdown

agent = await create_agent(
    "config.yaml", adapter, instrumentation=[otel(Providers(tracer_provider, meter_provider, logger_provider))]
)
shutdown()  # flush the default instrumentation's pipelines now (they also flush at exit)
```

- `otel(providers=None, capture_content=None)`: an `OtelInstrumentation`; `providers="global"` uses the providers registered with the OpenTelemetry API.
- `instrumentation()`: the process's default instance, which the adapter imports.
