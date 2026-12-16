"""agent/v1 reference validator and lock-file resolver (Python port of packages/ts/agentspec)."""

from .content import Content, FileContent, TreeContent, integrity_of
from .diagnostics import Diagnostic, DiagnosticCode
from .handlers import HandlerCatalog, HandlerInfo, HandlerKind, ParsedHandlerCatalog, parse_handler_catalog
from .locations import CORE_EVENTS, CORE_KEYS, ReferenceSite, reference_sites
from .lock import Lock, LockEntry, LockResult, create_lock, parse_lock, resolve_pinned, serialize_lock
from .reference import (
    REGISTRY_KINDS,
    FileReference,
    ParseReferenceOptions,
    Reference,
    ReferenceParseError,
    RegistryKind,
    RegistryReference,
    canonical_reference,
    compare_versions,
    parse_reference,
    satisfies,
    select_version,
)
from .resolver import (
    DirectoryRegistry,
    FileResolver,
    MemoryPart,
    MemoryRegistry,
    RegistryResolver,
    Resolved,
    ResolveError,
    ResolveErrorCode,
    resolve_reference,
)
from .schemas import SchemaCompileError, SchemaIssue, agent_schema, extension_schema, handlers_schema
from .secrets import SecretFinding, find_secrets
from .validate import ExtensionInfo, ValidationResult, validate_agent, validate_file
from .yaml_load import ParsedYaml, parse_yaml

__version__ = "0.1.0"

__all__ = [
    "CORE_EVENTS",
    "CORE_KEYS",
    "REGISTRY_KINDS",
    "Content",
    "Diagnostic",
    "DiagnosticCode",
    "DirectoryRegistry",
    "ExtensionInfo",
    "FileContent",
    "FileReference",
    "FileResolver",
    "HandlerCatalog",
    "HandlerInfo",
    "HandlerKind",
    "Lock",
    "LockEntry",
    "LockResult",
    "MemoryPart",
    "MemoryRegistry",
    "ParseReferenceOptions",
    "ParsedHandlerCatalog",
    "ParsedYaml",
    "Reference",
    "ReferenceParseError",
    "ReferenceSite",
    "RegistryKind",
    "RegistryReference",
    "RegistryResolver",
    "ResolveError",
    "ResolveErrorCode",
    "Resolved",
    "SchemaCompileError",
    "SchemaIssue",
    "SecretFinding",
    "TreeContent",
    "ValidationResult",
    "agent_schema",
    "canonical_reference",
    "compare_versions",
    "create_lock",
    "extension_schema",
    "find_secrets",
    "handlers_schema",
    "integrity_of",
    "parse_handler_catalog",
    "parse_lock",
    "parse_reference",
    "parse_yaml",
    "reference_sites",
    "resolve_pinned",
    "resolve_reference",
    "satisfies",
    "select_version",
    "serialize_lock",
    "validate_agent",
    "validate_file",
]
