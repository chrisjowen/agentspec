"""An `otel` block, resolved against the OpenTelemetry environment variables and the host's secrets."""

from __future__ import annotations

import json
import os
import re
from collections.abc import Mapping
from dataclasses import asdict, dataclass, field
from typing import Literal

from crewcompose_adapter import BindingError, InstrumentedTarget

OtlpProtocol = Literal["http/protobuf", "http/json", "grpc"]
_PLACEHOLDER = re.compile(r"\$\{secret:([A-Z][A-Z0-9_]*)\}")
_PROTOCOLS = ("http/protobuf", "http/json", "grpc")


@dataclass(frozen=True, slots=True)
class OtelSettings:
    service_name: str
    service_version: str | None = None
    #: The OTLP endpoint from the block, filled. None: the exporters read the standard environment variables.
    endpoint: str | None = None
    #: `http/json` is sent as protobuf: the Python exporters speak only protobuf, which every OTLP/HTTP receiver accepts.
    protocol: OtlpProtocol = "http/protobuf"
    headers: dict[str, str] = field(default_factory=dict)
    traces: bool = True
    metrics: bool = True
    logs: bool = True
    capture_content: bool = False
    sample_ratio: float = 1.0
    attributes: dict[str, str | int | float | bool] = field(default_factory=dict)

    def pipeline_key(self) -> str:
        """Settings that export to the same place share one pipeline: this is their key."""
        exported = asdict(self)
        del exported["capture_content"]
        return json.dumps(exported, sort_keys=True)


def _fill(value: str, target: InstrumentedTarget, where: str) -> str:
    def sub(match: re.Match[str]) -> str:
        secret = target.secrets(match.group(1))
        if secret is None:
            raise BindingError(f"secret {match.group(1)} (used by {where}) is not available")
        return secret

    return _PLACEHOLDER.sub(sub, value)


def _truthy(value: str | None) -> bool:
    return (value or "").lower() in ("true", "1", "yes")


def otel_settings(target: InstrumentedTarget, env: Mapping[str, str] | None = None) -> OtelSettings:
    """The settings for one agent or crew: its `otel` block over the OpenTelemetry environment variables."""
    env = os.environ if env is None else env
    block = target.blocks.get("otel") if isinstance(target.blocks.get("otel"), dict) else {}
    assert isinstance(block, dict)
    where = f'the otel block of {target.kind} "{target.name}"'
    signals = block.get("signals") if isinstance(block.get("signals"), dict) else {}
    headers = {str(k): _fill(str(v), target, where) for k, v in (block.get("headers") or {}).items()}
    attributes = {
        str(k): v for k, v in (block.get("attributes") or {}).items() if isinstance(v, str | int | float | bool)
    }
    protocol = block.get("protocol") if block.get("protocol") in _PROTOCOLS else env.get("OTEL_EXPORTER_OTLP_PROTOCOL")
    endpoint = block.get("endpoint")
    filled_endpoint = _fill(endpoint, target, where) if isinstance(endpoint, str) and endpoint != "" else ""
    return OtelSettings(
        service_name=block["service_name"]
        if isinstance(block.get("service_name"), str)
        else (env.get("OTEL_SERVICE_NAME") or target.name),
        service_version=target.version,
        endpoint=filled_endpoint if filled_endpoint != "" else None,
        protocol=protocol if protocol in _PROTOCOLS else "http/protobuf",  # type: ignore[arg-type]
        headers=headers,
        traces=signals.get("traces") is not False,
        metrics=signals.get("metrics") is not False,
        logs=signals.get("logs") is not False,
        capture_content=block.get("capture_content") is True
        or _truthy(env.get("OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT")),
        sample_ratio=float(block["sample_ratio"]) if isinstance(block.get("sample_ratio"), int | float) else 1.0,
        attributes=attributes,
    )
