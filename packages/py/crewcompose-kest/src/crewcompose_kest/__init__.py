"""Optional Kest integration for crewcompose.

The `kest` guard checks events against Rego or Cedar policies with Kest's engines; the `kest` hook signs
each event into a Kest lineage (an Ed25519-signed Merkle DAG passport) that a crew run and its members
share; the `kest@1` extension block configures both. Kest (https://github.com/eterna2/kest, PolyForm
Shield 1.0.0) is not installed with this package: install `crewcompose-kest[kest]` or `kest[rego,cedar]`.
"""

from .handlers import DESCRIPTION, HANDLER, WITH_SCHEMA, kest_applier, register_kest
from .runtime import (
    KEST_INSTALL,
    GuardOutcome,
    Kest,
    KestEvent,
    KestNotInstalledError,
    KestPolicyError,
    LineageError,
    require_kest,
)
from .settings import KestSettings, KestSettingsError, TaintRule, block_schema, load_settings, settings_from_agent
from .sidecar import KestServer

__all__ = [
    "DESCRIPTION",
    "HANDLER",
    "KEST_INSTALL",
    "WITH_SCHEMA",
    "GuardOutcome",
    "Kest",
    "KestEvent",
    "KestNotInstalledError",
    "KestPolicyError",
    "KestServer",
    "KestSettings",
    "KestSettingsError",
    "LineageError",
    "TaintRule",
    "block_schema",
    "kest_applier",
    "load_settings",
    "register_kest",
    "require_kest",
    "settings_from_agent",
]
