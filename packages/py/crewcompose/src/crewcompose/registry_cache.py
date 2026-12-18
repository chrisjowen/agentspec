"""A local cache of parts downloaded from a remote registry (port of packages/ts/crewcompose/src/registry-cache.ts)."""

from __future__ import annotations

import base64
import json
import os
import time

from .content import Content, FileContent, TreeContent, integrity_of


def default_cache_dir() -> str:
    """The default cache directory.

    `$CREWCOMPOSE_CACHE_DIR`, else `$XDG_CACHE_HOME/crewcompose/registry`, else `~/.cache/crewcompose/registry`.
    """
    if os.environ.get("CREWCOMPOSE_CACHE_DIR"):
        return os.environ["CREWCOMPOSE_CACHE_DIR"]
    base = os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache")
    return os.path.join(base, "crewcompose", "registry")


class RegistryCache:
    """One JSON file per exact version: `<dir>/<kind>/<registry>/<name>/<version>.json`.

    Published versions are immutable, so a cached version is served without asking the registry;
    every read re-hashes the content and treats a record that no longer matches as a miss.
    The TypeScript package uses the same layout, so the two share a cache.
    """

    def __init__(self, directory: str | os.PathLike[str]) -> None:
        self.dir = os.fspath(directory)

    def _path(self, kind: str, registry: str, name: str, version: str) -> str:
        return os.path.join(self.dir, kind, registry, name, f"{version}.json")

    def get(self, kind: str, registry: str, name: str, version: str) -> tuple[Content, str] | None:
        """The cached content and its integrity, or None on a miss."""
        try:
            with open(self._path(kind, registry, name, version), encoding="utf-8") as handle:
                record = json.load(handle)
            files = {str(path): base64.b64decode(data) for path, data in dict(record.get("files") or {}).items()}
        except (OSError, ValueError, TypeError, AttributeError):
            return None
        content: Content
        if record.get("type") == "file" and len(files) == 1:
            content = FileContent(next(iter(files.values())))
        elif record.get("type") == "tree":
            content = TreeContent(files)
        else:
            return None
        integrity = integrity_of(content)
        return (content, integrity) if integrity == record.get("integrity") else None

    def put(self, kind: str, registry: str, name: str, version: str, content: Content, file_name: str) -> None:
        if isinstance(content, FileContent):
            files = {file_name: base64.b64encode(content.data).decode("ascii")}
        else:
            files = {path: base64.b64encode(data).decode("ascii") for path, data in content.files.items()}
        record = {"integrity": integrity_of(content), "type": content.type, "files": files}
        path = self._path(kind, registry, name, version)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        # Write then rename, so a concurrent reader never sees half a record.
        temp = f"{path}.{os.getpid()}.{time.time_ns()}.tmp"
        with open(temp, "w", encoding="utf-8") as handle:
            json.dump(record, handle)
        os.replace(temp, path)
