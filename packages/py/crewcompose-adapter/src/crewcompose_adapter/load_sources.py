"""Resolving an agent's `memory`, `knowledge` and `session` blocks, and the agent's content hash."""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import PurePosixPath
from typing import Any

from crewcompose import Diagnostic, FileContent, knowledge_validator, validate_issues
from crewcompose.lock import _canonical  # the same canonical JSON lock files use

from .load_parts import ResolveState, fetch_part, part_document
from .types import KnowledgeDocument, KnowledgeLiveSpec, KnowledgePartSpec, KnowledgeSpec, MemorySpec, SessionPolicy

_DEFAULT_TOP_K = 5


def parse_retention(value: str) -> int:
    """`30d` → 2592000000, `12h` → 43200000 (milliseconds)."""
    match = re.fullmatch(r"([1-9][0-9]*)(h|d)", value)
    if not match:
        raise ValueError(f"invalid retention {value!r}")
    return int(match.group(1)) * (86_400_000 if match.group(2) == "d" else 3_600_000)


def _top_k(entry: dict[str, Any]) -> int:
    value = entry.get("top_k")
    if isinstance(value, bool):
        return _DEFAULT_TOP_K
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return _DEFAULT_TOP_K


def resolve_memory(memory: Any) -> list[MemorySpec]:
    """The validated `memory:` block as MemorySpecs, defaults applied (`read: tool`, `write: none`, `top_k: 5`)."""
    if not isinstance(memory, dict):
        return []
    out: list[MemorySpec] = []
    for name, entry in memory.items():
        if not isinstance(entry, dict):
            continue
        retention = entry["retention"] if isinstance(entry.get("retention"), str) else None
        out.append(
            MemorySpec(
                name=name,
                provider=str(entry.get("provider")),
                scope=entry.get("scope"),  # type: ignore[arg-type]  # checked by the schema
                read=entry.get("read", "tool"),
                write=entry.get("write", "none"),
                top_k=_top_k(entry),
                with_=entry["with"] if isinstance(entry.get("with"), dict) else {},
                description=entry["description"] if isinstance(entry.get("description"), str) else None,
                retention=retention,
                retention_ms=parse_retention(retention) if retention is not None else None,
            )
        )
    return out


def session_policy(session: dict[str, Any]) -> SessionPolicy:
    """The `session:` block."""
    retention = session.get("retention")
    return SessionPolicy(
        durable=session.get("durable") is True, retention=retention if isinstance(retention, str) else None
    )


def document_glob(glob: str) -> re.Pattern[str]:
    """A `documents` glob as a regular expression over `/`-separated paths: `**` spans directories, `*` and `?` do not."""
    pattern = ""
    i = 0
    while i < len(glob):
        ch = glob[i]
        if ch == "*" and glob[i + 1 : i + 2] == "*":
            slash = glob[i + 2 : i + 3] == "/"
            pattern += "(?:.*/)?" if slash else ".*"
            i += 3 if slash else 2
            continue
        pattern += "[^/]*" if ch == "*" else "[^/]" if ch == "?" else re.escape(ch)
        i += 1
    return re.compile(f"^{pattern}\\Z")


def _utf16(path: str) -> bytes:
    """Sort key matching JavaScript's default string order (UTF-16 code units)."""
    return path.encode("utf-16-be", "surrogatepass")


def resolve_knowledge(state: ResolveState, knowledge: Any) -> list[KnowledgeSpec]:
    """Resolve the `knowledge:` block.

    A part's documents are its files that match the `knowledge.yaml` manifest's `documents`
    globs, in path order; a single-file part is one document.
    """
    if not isinstance(knowledge, dict):
        return []
    out: list[KnowledgeSpec] = []
    for name, entry in knowledge.items():
        if not isinstance(entry, dict):
            continue
        search = entry.get("search", "tool")
        description = entry["description"] if isinstance(entry.get("description"), str) else None
        if isinstance(entry.get("provider"), str):
            config = entry["with"] if isinstance(entry.get("with"), dict) else {}
            out.append(KnowledgeLiveSpec(name, entry["provider"], config, search, _top_k(entry), description))
            continue
        raw = str(entry.get("use"))
        pointer = f"/knowledge/{name}/use"
        part = fetch_part(state, raw, pointer, kind="knowledge")
        if part is None:
            continue
        ref, resolved = part
        content = resolved.content
        if isinstance(content, FileContent):
            path = PurePosixPath(ref.path).name if ref.scheme == "file" else f"{ref.name}.md"
            documents = [KnowledgeDocument(path, content.data.decode("utf-8"))]
        else:
            manifest = part_document(state, content, "knowledge.yaml", "knowledge/v1", raw, pointer)
            if manifest is None:
                continue
            issues = validate_issues(knowledge_validator, manifest)
            if issues:
                for issue in issues:
                    state.diagnostics.append(
                        Diagnostic("schema", pointer, f"{raw}: knowledge.yaml{issue.pointer}: {issue.message}")
                    )
                continue
            globs = [document_glob(g) for g in manifest["documents"]]
            paths = [p for p in content.files if p != "knowledge.yaml" and any(g.search(p) for g in globs)]
            documents = [KnowledgeDocument(p, content.files[p].decode("utf-8")) for p in sorted(paths, key=_utf16)]
        out.append(KnowledgePartSpec(name, raw, resolved.integrity, documents, search, _top_k(entry), description))
    return out


def agent_hash(source: bytes | None, doc: Any) -> str:
    """The content hash of the agent file, from the very bytes that were parsed (never a second read,
    which could see a newer file), or of a document's canonical JSON when it did not come from disk."""
    if source is not None:
        data = source
    else:
        data = json.dumps(_canonical(doc), separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return f"sha256-{hashlib.sha256(data).hexdigest()}"
