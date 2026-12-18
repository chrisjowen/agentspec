"""Kest's own errors, and the check for whether the (optional) Kest library is installed at all."""

from __future__ import annotations

from typing import Any

KEST_INSTALL = 'pip install "crewcompose-kest[kest]" (or install "kest[rego,cedar]" yourself)'


class KestNotInstalledError(ImportError):
    """Kest, or the policy engine an entry asks for, is not installed."""


class KestPolicyError(ValueError):
    """A kest entry's policy is missing, outside the policy root, or cannot be loaded."""


class LineageError(ValueError):
    """A lineage failed verification: a broken Merkle link, a bad signature or an unknown signer."""


def require_kest() -> Any:
    """Import `kest.core`, or explain how to install it."""
    try:
        import kest.core
    except ImportError as error:
        raise KestNotInstalledError(
            "the kest handlers need the Kest library (https://github.com/eterna2/kest), which crewcompose does not "
            "install: it is licensed under PolyForm Shield 1.0.0, so check its terms suit you, then install it "
            f"yourself: {KEST_INSTALL}"
        ) from error
    return kest.core
