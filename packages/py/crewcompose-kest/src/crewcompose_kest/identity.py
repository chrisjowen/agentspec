"""Ed25519 identities: reading a signing key out of a secret, and wrapping keys as PassportVerifier expects."""

from __future__ import annotations

import base64
import binascii
from collections.abc import Callable
from typing import Any, TypeAlias

#: Looks up a secret by name; None when it is not available.
SecretResolver: TypeAlias = Callable[[str], "str | None"]


def _read_key(value: str) -> Any:
    """An Ed25519 private key from PEM, or from its 32-byte seed as base64 or hex."""
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ed25519

    text = value.strip()
    if text.startswith("-----BEGIN"):
        key = serialization.load_pem_private_key(text.encode(), password=None)
        if not isinstance(key, ed25519.Ed25519PrivateKey):
            raise ValueError("the signing key is not an Ed25519 key")
        return key
    for decode in (bytes.fromhex, base64.b64decode, base64.urlsafe_b64decode):
        try:
            seed = decode(text)
        except (ValueError, binascii.Error):
            continue
        if len(seed) == 32:
            return ed25519.Ed25519PrivateKey.from_private_bytes(seed)
    raise ValueError("the signing key is neither PEM nor a 32-byte seed in base64 or hex")


def _signing_identity(kest: Any, principal: str, key: Any | None) -> Any:
    """Kest's static identity, signing with `key` (or an ephemeral one) and exposing the public key verifiers need."""

    class SigningIdentity(kest.StaticIdentity):
        @property
        def public_key(self) -> Any:
            return self.private_key.public_key()

    identity = SigningIdentity(principal)
    if key is not None:
        identity.private_key = key
    return identity


def _verifier(identity: Any) -> Any:
    """The identity as PassportVerifier needs it: with a public key (Kest's own local identities keep only the private one)."""
    if hasattr(identity, "public_key"):
        return identity
    private = getattr(identity, "private_key", None)
    return _PublicKey(private.public_key()) if private is not None else identity


class _PublicKey:
    """Wraps an Ed25519 public key (or its PEM) as the provider PassportVerifier expects."""

    def __init__(self, key: Any) -> None:
        if isinstance(key, str | bytes):
            from cryptography.hazmat.primitives import serialization

            key = serialization.load_pem_public_key(key.encode() if isinstance(key, str) else key)
        self.public_key = key
