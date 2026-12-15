"""The bytes a reference resolves to, and their `sha256-` integrity."""

from __future__ import annotations

import hashlib
import os
import stat
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import TypeAlias


@dataclass(frozen=True, slots=True)
class FileContent:
    """A single file's bytes."""

    data: bytes
    type: str = field(default="file", init=False)


@dataclass(frozen=True, slots=True)
class TreeContent:
    """A directory tree keyed by POSIX relative path."""

    files: Mapping[str, bytes]
    type: str = field(default="tree", init=False)


#: The bytes a reference resolves to: one file, or a directory tree keyed by POSIX relative path.
Content: TypeAlias = FileContent | TreeContent


def sha256_hex(data: bytes | str) -> str:
    if isinstance(data, str):
        data = data.encode("utf-8")
    return hashlib.sha256(data).hexdigest()


def _path_bytes(path: str) -> bytes:
    return path.encode("utf-8", "surrogateescape")


def integrity_of(content: Content) -> str:
    """Content hash in `sha256-<hex>` form.

    A file hashes its bytes. A tree hashes the listing of `<sha256 hex of file>  <path>\\n`
    lines sorted by path bytewise, the same lines `sha256sum` prints.
    """
    if isinstance(content, FileContent):
        return f"sha256-{sha256_hex(content.data)}"
    listing = b"".join(
        sha256_hex(content.files[p]).encode("ascii") + b"  " + _path_bytes(p) + b"\n"
        for p in sorted(content.files, key=_path_bytes)
    )
    return f"sha256-{sha256_hex(listing)}"


def content_file(content: Content, path: str) -> bytes | None:
    """Read one file of a resolved part by path; a file part answers to any name."""
    if isinstance(content, FileContent):
        return content.data
    return content.files.get(path)


class ContainmentError(Exception):
    """A path that resolves (through symbolic links) outside the directory it must stay in."""


def is_inside(root: str, target: str) -> bool:
    rel = os.path.relpath(target, root)
    return rel in ("", ".") or (not rel.startswith("..") and not rel.startswith(os.sep))


def _realpath(path: str) -> str:
    return os.path.realpath(path, strict=True)


def read_content(root: str | os.PathLike[str], target: str | os.PathLike[str]) -> Content:
    """Read `target` (a file or directory) as Content.

    Symbolic links are followed only while they stay inside `root`; anything that
    resolves outside raises ContainmentError. A missing path raises FileNotFoundError
    (or NotADirectoryError when a parent is a file).
    """
    root, target = os.fspath(root), os.fspath(target)
    real_root = _realpath(root)
    real_target = _realpath(target)
    if not is_inside(real_root, real_target):
        raise ContainmentError(f"{target} resolves outside {root}")
    st = os.lstat(real_target)
    if stat.S_ISREG(st.st_mode):
        with open(real_target, "rb") as f:
            return FileContent(f.read())
    files: dict[str, bytes] = {}
    _walk(real_root, real_target, "", files, frozenset([real_target]))
    return TreeContent(files)


def _walk(real_root: str, directory: str, prefix: str, files: dict[str, bytes], ancestors: frozenset[str]) -> None:
    with os.scandir(directory) as entries:
        listing = list(entries)
    for entry in listing:
        full = os.path.join(directory, entry.name)
        path = prefix + entry.name
        real = _realpath(full) if entry.is_symlink() else full
        if not is_inside(real_root, real):
            raise ContainmentError(f"{full} links outside {real_root}")
        st = os.lstat(real)
        if stat.S_ISDIR(st.st_mode):
            if real in ancestors:
                raise ContainmentError(f"{full} links back to one of its parents")
            _walk(real_root, real, f"{path}/", files, ancestors | {real})
        elif stat.S_ISREG(st.st_mode):
            with open(real, "rb") as f:
                files[path] = f.read()
