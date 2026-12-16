"""The Kest runtime behind the kest handlers: policies, identity and the signed lineage of each session."""

from __future__ import annotations

import base64
import binascii
import dataclasses
import hashlib
import json
import os
import re
import threading
import uuid
from collections import OrderedDict
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, TypeAlias

from ruamel.yaml import YAML

from .settings import MATCH_KEYS, KestSettings, TaintRule

KEST_INSTALL = 'pip install "agentspec-kest[kest]" (or install "kest[rego,cedar]" yourself)'

Verdict: TypeAlias = Literal["allow", "deny", "ask"]
GateVerdict: TypeAlias = Literal["approve", "fix", "deny", "ask"]
#: Looks up a secret by name; None when it is not available.
SecretResolver: TypeAlias = Callable[[str], "str | None"]

_ENGINES = ("rego", "cedar")
_CLASSIFICATIONS = ("system", "data", "critic", "snapshot", "sanitizer")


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
            "the kest handlers need the Kest library (https://github.com/eterna2/kest), which agentspec does not "
            "install: it is licensed under PolyForm Shield 1.0.0, so check its terms suit you, then install it "
            f"yourself: {KEST_INSTALL}"
        ) from error
    return kest.core


def glob_match(glob: str, name: str) -> bool:
    """Hook and guard `match:` globs: `*` is any run of characters, `?` exactly one, everything else itself."""
    pattern = "".join(".*" if ch == "*" else "." if ch == "?" else re.escape(ch) for ch in glob)
    return re.fullmatch(pattern, name, flags=re.DOTALL) is not None


def plain(value: Any) -> Any:
    """`value` as JSON data: dataclasses become objects, and anything else unknown becomes its string."""
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        return {f.name.rstrip("_"): plain(getattr(value, f.name)) for f in dataclasses.fields(value)}
    if isinstance(value, Mapping):
        return {str(k): plain(v) for k, v in value.items()}
    if isinstance(value, list | tuple | set | frozenset):
        return [plain(v) for v in value]
    if value is None or isinstance(value, bool | int | float | str):
        return value
    return str(value)


def _digest(value: Any) -> str:
    return hashlib.sha256(json.dumps(plain(value), sort_keys=True, separators=(",", ":")).encode()).hexdigest()


@dataclass(slots=True)
class KestEvent:
    """An agentspec event, as the kest handlers see it in either language."""

    name: str
    data: dict[str, Any]
    session_id: str
    #: The agent's name, or the crew's for crew events.
    agent: str
    #: The fields `match:` narrows on that the event involves: `tool`, `command`, `from`, `to`, ...
    subject: dict[str, str] = field(default_factory=dict)
    #: For hooks: the final verdict of the event's guards.
    verdict: str | None = None

    @property
    def lineage_key(self) -> str:
        """The lineage this event belongs to: a crew/v2 workflow instance, else the session, where a crew
        member's session (`<run>:<member>`) shares its crew run's."""
        if "workflow" in self.subject and isinstance(self.data.get("key"), str):
            return f"{self.subject['workflow']}/{self.data['key']}"
        return self.session_id.split(":", 1)[0]

    @property
    def object(self) -> tuple[str, str]:
        """What the event acts on, as a Kest object: its kind and id."""
        for kind, key in (("tool", "tool"), ("command", "command"), ("gate", "gate"), ("message", "to")):
            if key in self.subject:
                return kind, self.subject[key]
        return "event", self.name

    @classmethod
    def of(cls, event: Any) -> KestEvent:
        """From an agentspec_adapter `PolicyEvent`."""
        subject = {key: getattr(event, "from_" if key == "from" else key, None) for key in MATCH_KEYS}
        return cls(
            name=event.name,
            data=plain(event.data),
            session_id=event.session.id,
            agent=event.session.agent,
            subject={k: v for k, v in subject.items() if isinstance(v, str)},
            verdict=getattr(event, "verdict", None),
        )

    @classmethod
    def from_json(cls, body: Mapping[str, Any]) -> KestEvent:
        """From the TypeScript adapter's `PolicyEvent`, as the sidecar receives it."""
        session = body.get("session") or {}
        return cls(
            name=str(body["name"]),
            data=dict(body.get("data") or {}),
            session_id=str(session.get("id", "")),
            agent=str(session.get("agent", "")),
            subject={k: body[k] for k in MATCH_KEYS if isinstance(body.get(k), str)},
            verdict=body.get("verdict"),
        )


@dataclass(slots=True)
class _Lineage:
    passport: Any
    #: SHA-256 of the newest entry (the chain tip), None for an empty lineage.
    tip: str | None = None
    trust: int | None = None
    taints: frozenset[str] = frozenset()


@dataclass(slots=True)
class _Policy:
    ref: str
    name: str
    engine_name: str
    engine: Any
    source: str
    package: str | None


@dataclass(frozen=True, slots=True)
class GuardOutcome:
    verdict: Verdict
    reason: str | None = None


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


def _cedar_safe(value: Any) -> Any:
    """Cedar has no null and no floating point: drop nulls, write floats as strings."""
    if isinstance(value, dict):
        return {k: _cedar_safe(v) for k, v in value.items() if v is not None}
    if isinstance(value, list):
        return [_cedar_safe(v) for v in value if v is not None]
    if isinstance(value, float):
        return str(value)
    return value


class Kest:
    """Checks agentspec events against Kest policies and signs what happened into a Kest lineage.

    One instance serves every session of a host: lineages are kept per session (a crew run and its
    members share one), in memory. Policies (`with: { policy: file:... }`) resolve against the file
    that names them when it was bound with `bind`, otherwise against `root`.
    """

    def __init__(
        self,
        settings: KestSettings | None = None,
        *,
        root: str | os.PathLike[str] = ".",
        secrets: SecretResolver = os.environ.get,
        identity: Any = None,
    ) -> None:
        self._kest = require_kest()
        self.settings = settings or KestSettings()
        self.root = Path(root).resolve()
        self.identity = identity if identity is not None else self._identity(secrets)
        self._policies: dict[tuple[Path, str], _Policy] = {}
        self._bound: dict[tuple[str, str], Path] = {}
        self._lineages: dict[str, _Lineage] = {}
        self._lock = threading.RLock()

    @property
    def principal(self) -> str:
        return self.identity.get_identity()

    def _identity(self, secrets: SecretResolver) -> Any:
        if self.settings.source == "auto":
            return self._kest.get_default_identity()
        key = None
        if self.settings.signing_key is not None:
            value = secrets(self.settings.signing_key)
            if not value:
                raise KestPolicyError(f"the kest signing key needs secret {self.settings.signing_key}, which is not available")
            try:
                key = _read_key(value)
            except ValueError as error:
                raise KestPolicyError(f"secret {self.settings.signing_key}: {error}") from None
        return _signing_identity(self._kest, self.settings.principal, key)

    # ---- policies -------------------------------------------------------------------------------

    def bind(self, path: str | os.PathLike[str]) -> Kest:
        """Resolve the kest policies an agent or crew file names (and the files it references with
        `file:`, recursively) against the file that names them, loading each policy now so a missing or
        broken policy fails here rather than at the first event."""
        seen: set[Path] = set()
        pending = [Path(path).resolve()]
        while pending:
            file = pending.pop()
            if file in seen:
                continue
            seen.add(file)
            document = YAML(typ="safe").load(file.read_text("utf-8")) or {}
            if not isinstance(document, dict):
                continue
            name = str(document.get("name", ""))
            for entry in _kest_entries(document):
                ref = entry.get("policy")
                if isinstance(ref, str):
                    target = _file_ref(ref, file.parent)
                    self._bound[(name, ref)] = target
                    self._load(target, ref, entry.get("engine"))
            pending.extend(_file_ref(ref, file.parent) for ref in _referenced_files(document))
        return self

    def _path(self, ref: str, agent: str) -> Path:
        if not ref.startswith("file:"):
            raise KestPolicyError(f'policy "{ref}" must be a file: reference, e.g. file:./policies/commands.rego')
        bound = self._bound.get((agent, ref))
        if bound is None:
            # An event that does not name the file's agent (a crew/v2 gate names its workflow): any bound
            # file naming this reference will do, as long as they all mean the same policy.
            candidates = {path for (_, r), path in self._bound.items() if r == ref}
            if len(candidates) > 1:
                named = ", ".join(sorted(str(path) for path in candidates))
                raise KestPolicyError(f'policy "{ref}" is ambiguous for agent "{agent}": bound to {named}')
            bound = candidates.pop() if candidates else None
        if bound is not None:
            return bound
        path = (self.root / ref.removeprefix("file:")).resolve()
        if not path.is_relative_to(self.root):
            raise KestPolicyError(f'policy "{ref}" is outside the policy root {self.root}')
        return path

    def _load(self, path: Path, ref: str, engine: str | None) -> _Policy:
        engine_name = engine or path.suffix.lstrip(".")
        if engine_name not in _ENGINES:
            raise KestPolicyError(f'policy "{ref}": say engine: rego or engine: cedar (the file is neither .rego nor .cedar)')
        with self._lock:
            cached = self._policies.get((path, engine_name))
            if cached is not None:
                return cached
            try:
                source = path.read_text("utf-8")
            except OSError as error:
                raise KestPolicyError(f'policy "{ref}" cannot be read: {error.strerror or error}') from None
            name = re.sub(r"[^a-z0-9_]", "_", path.stem.lower()) or "policy"
            try:
                if engine_name == "rego":
                    engine_obj = self._kest.RegoLocalEngine(policies={name: source}, cache=_DecisionCache())
                else:
                    engine_obj = self._kest.CedarLocalEngine(policies={name: source}, entities=[])
            except ImportError as error:
                raise KestNotInstalledError(
                    f'the {engine_name} engine needs Kest\'s "{engine_name}" extra: pip install "kest[{engine_name}]" ({error})'
                ) from error
            except Exception as error:
                raise KestPolicyError(f'policy "{ref}" ({engine_name}) does not load: {error}') from None
            package = None
            if engine_name == "rego":
                match = re.search(r"^\s*package\s+([\w.]+)", source, flags=re.MULTILINE)
                package = match.group(1) if match else f"kest.{name}"
            policy = _Policy(ref, name, engine_name, engine_obj, source, package)
            self._policies[(path, engine_name)] = policy
            return policy

    def _policy(self, config: Mapping[str, Any], agent: str) -> _Policy:
        ref = config.get("policy")
        if not isinstance(ref, str):
            raise KestPolicyError("a kest guard needs with.policy, e.g. { policy: file:./policies/commands.rego }")
        return self._load(self._path(ref, agent), ref, config.get("engine"))

    def _reasons(self, policy: _Policy, document: dict[str, Any]) -> list[str]:
        """A Rego policy's `reason` (a string) or `reasons` (a set of strings), when it gives them."""
        if policy.engine_name != "rego":
            return []
        try:
            from regopy import Interpreter

            interpreter = Interpreter()
            interpreter.add_module(policy.name, policy.source)
            interpreter.set_input(document)
            found: list[str] = []
            for rule in ("reason", "reasons"):
                results = interpreter.query(f"data.{policy.package}.{rule}").results
                values = results[0].expressions if results else []
                for value in values:
                    found.extend([value] if isinstance(value, str) else [v for v in value if isinstance(v, str)])
            return found
        except Exception:
            return []

    # ---- guards and gates -----------------------------------------------------------------------

    def context(self, event: KestEvent, policy_name: str = "") -> dict[str, Any]:
        """The evaluation context a policy sees, in Kest's shape (subject, object, environment), with the
        flat keys Kest's engines read (principal, trust_score, ...) alongside."""
        with self._lock:
            lineage = self._lineages.get(event.lineage_key)
            trust = lineage.trust if lineage and lineage.trust is not None else self.settings.initial_trust
            taints = sorted(lineage.taints) if lineage else []
            tip = lineage.tip if lineage and lineage.tip else "0"
        principal = self.principal
        user = self.settings.user or ""
        kind, object_id = event.object
        subject = {
            "workload": principal,
            "user": user,
            "agent": event.agent,
            "task": event.session_id,
            "trust_score": trust,
            "taints": taints,
        }
        return {
            "principal": principal,
            "identity": principal,
            "user": user,
            "agent": event.agent,
            "task": event.session_id,
            "trust_score": trust,
            "taints": taints,
            "event": event.name,
            "subject": subject,
            "object": {"id": object_id, "kind": kind, **event.subject, "attributes": plain(event.data)},
            "environment": {
                "event": event.name,
                "is_root": tip == "0",
                "source_type": "internal",
                "parent_hash": tip,
                "policy_names": [policy_name] if policy_name else [],
                "policy_tier": "function",
                "active_deviations": [],
            },
        }

    def check(self, event: KestEvent, config: Mapping[str, Any]) -> GuardOutcome:
        """The kest guard: evaluate `with.policy` on the event. A deny becomes `with.on_deny` (deny, or ask)."""
        policy = self._policy(config, event.agent)
        context = self.context(event, policy.name)
        kind, object_id = event.object
        evaluated = _cedar_safe(context) if policy.engine_name == "cedar" else context
        with self._lock:  # an engine's interpreter holds one input at a time
            allowed = policy.engine.evaluate(object_id, [policy.name], evaluated)
        if allowed:
            return GuardOutcome("allow")
        reasons = self._reasons(policy, {**context, "resource": object_id})
        reason = "; ".join(reasons) if reasons else f"{kind} {object_id!r} is not allowed"
        verdict: Verdict = "ask" if config.get("on_deny") == "ask" else "deny"
        return GuardOutcome(verdict, f'Kest policy {policy.ref} ({policy.engine_name}): {reason}')

    def decide(self, request: Mapping[str, Any], config: Mapping[str, Any] | None = None) -> dict[str, Any]:
        """The kest gate decider (crew/v2): evaluate the gate's `with.policy`. A deny denies; an allow passes
        the gate on (`ask`) to the next decider, or approves when the gate says `on_allow: approve`."""
        context = dict(request.get("context") or {})
        settings = {**(config or {}), **{k: v for k, v in context.items() if k in ("policy", "engine")}}
        subject = {k: str(request[k]) for k in ("workflow", "gate", "stage") if request.get(k) is not None}
        event = KestEvent(
            name="on_gate",
            data={"key": str(request.get("key", "")), "question": request.get("question", ""), "context": context},
            session_id=str(request.get("id", "")),
            agent=str(request.get("workflow", "")),
            subject=subject,
        )
        outcome = self.check(event, settings)
        if outcome.verdict == "allow":
            approve = context.get("on_allow", (config or {}).get("on_allow")) == "approve"
            return {"verdict": "approve" if approve else "ask", "reason": "allowed by Kest policy"}
        return {"verdict": "deny", "reason": outcome.reason}

    # ---- lineage --------------------------------------------------------------------------------

    def record(self, event: KestEvent, config: Mapping[str, Any] | None = None) -> str:
        """The kest hook: sign the event into its lineage and return the new entry (a JWS)."""
        config = config or {}
        rules = [rule for rule in self.settings.taints if _rule_matches(rule, event)]
        added = [*config.get("add_taints", ()), *(t for rule in rules for t in rule.add)]
        removed = [*config.get("remove_taints", ()), *(t for rule in rules for t in rule.remove)]
        origin = config.get("origin") or next((rule.origin for rule in reversed(rules) if rule.origin), None)
        classification = config.get("classification", "system")
        if classification not in _CLASSIFICATIONS:
            raise ValueError(f"classification must be one of {', '.join(_CLASSIFICATIONS)}")
        kind, object_id = event.object
        with self._lock:
            lineage = self._lineage(event.lineage_key)
            origin_score = self._kest_origin_trust(origin)
            if lineage.trust is None:
                trust = origin_score if origin_score is not None else self.settings.initial_trust
            else:
                trust = self._kest.DefaultTrustEvaluator().calculate(origin_score if origin_score is not None else 100, [lineage.trust])
            taints = (set(lineage.taints) | set(added)) - set(removed)
            labels = {
                "principal": self.principal,
                "agent": event.agent,
                "session": event.session_id,
                "event": event.name,
                **{f"subject.{k}": v for k, v in event.subject.items()},
                **({"verdict": event.verdict} if event.verdict else {}),
                "kest.identity": json.dumps({"user": self.settings.user or "", "agent": event.agent}),
            }
            entry = self._kest.KestEntry(
                entry_id=str(uuid.uuid4()),
                operation=f"{event.name}:{kind}:{object_id}",
                classification=classification,
                trust_score=trust,
                parent_ids=[lineage.tip or "0"],
                labels=labels,
                added_taints=sorted(set(added)),
                removed_taints=sorted(set(removed)),
                taints=sorted(taints),
                policy_context={"function_policies": [str(config["policy"])] if config.get("policy") else []},
            )
            # Bind the entry to what happened without carrying it: hashes of the event's input and output.
            entry._input_hash = _digest({k: v for k, v in event.data.items() if k not in ("result", "reply", "output")})
            entry._content_hash = _digest({k: v for k, v in event.data.items() if k in ("result", "reply", "output")})
            jws = self._kest.sign_entry(entry, self.identity)
            lineage.passport.add_signature(jws)
            lineage.tip = hashlib.sha256(jws.encode()).hexdigest()
            lineage.trust = trust
            lineage.taints = frozenset(taints)
            return jws

    def _kest_origin_trust(self, origin: str | None) -> int | None:
        if origin is None:
            return None
        from kest.core.models.passport import ORIGIN_TRUST_MAP

        if origin not in ORIGIN_TRUST_MAP:
            raise ValueError(f'unknown Kest origin "{origin}" (known: {", ".join(sorted(ORIGIN_TRUST_MAP))})')
        return int(ORIGIN_TRUST_MAP[origin])

    def _lineage(self, key: str) -> _Lineage:
        lineage = self._lineages.get(key)
        if lineage is None:
            lineage = self._lineages[key] = _Lineage(self._kest.Passport())
        return lineage

    def lineage(self, key: str) -> list[str]:
        """The entries of a lineage (JWS compact strings), oldest first."""
        with self._lock:
            lineage = self._lineages.get(key)
            return list(lineage.passport.entries) if lineage else []

    def keys(self) -> list[str]:
        with self._lock:
            return list(self._lineages)

    def forget(self, key: str) -> None:
        with self._lock:
            self._lineages.pop(key, None)

    def verify(self, key: str, trusted: Mapping[str, Any] | None = None) -> int:
        """Verify a lineage: every Merkle link, and every signature against this host's key or a key in
        `trusted` (principal to Ed25519 public key or Kest identity). Returns the number of entries.
        Raises LineageError when any check fails, including an entry whose signer is not known."""
        entries = self.lineage(key)
        providers: dict[str, Any] = {self.principal: _verifier(self.identity)}
        for principal, value in (trusted or {}).items():
            providers[principal] = value if hasattr(value, "public_key") else _PublicKey(value)
        for jws in entries:
            payload = self._kest.Passport._decode_payload(jws)
            principal = payload.get("labels", {}).get("principal")
            if principal not in providers or not hasattr(providers[principal], "public_key"):
                raise LineageError(f"entry {payload.get('entry_id')} is signed by {principal!r}, whose key is not trusted")
        try:
            self._kest.PassportVerifier.verify(self._kest.Passport(entries=entries), providers)
        except ValueError as error:
            raise LineageError(str(error)) from None
        return len(entries)

    def public_key_pem(self) -> str | None:
        """This host's verification key, for whoever verifies its lineages elsewhere."""
        from cryptography.hazmat.primitives import serialization

        key = getattr(_verifier(self.identity), "public_key", None)
        if key is None:
            return None
        return key.public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo).decode()

    def baggage(self, key: str) -> dict[str, str]:
        """The lineage as Kest's OpenTelemetry baggage entries (`kest.passport` or `kest.passport_z`, and `kest.chain_tip`)."""
        with self._lock:
            lineage = self._lineage(key)
            packed = dict(self._kest.BaggageManager.pack(lineage.passport))
            packed["kest.chain_tip"] = lineage.tip or "0"
            return packed

    def baggage_header(self, key: str) -> str:
        """The lineage as a W3C `baggage` header value, for a request to a remote member."""
        from urllib.parse import quote

        return ",".join(f"{k}={quote(v, safe='')}" for k, v in self.baggage(key).items())

    def adopt(self, key: str, baggage: Mapping[str, str] | str) -> int:
        """Continue a lineage that arrived as baggage (entries or a `baggage` header value): this host's next
        entries for `key` chain to its tip. Returns the number of entries adopted."""
        if isinstance(baggage, str):
            from urllib.parse import unquote

            pairs = (item.split(";", 1)[0].split("=", 1) for item in baggage.split(",") if "=" in item)
            baggage = {k.strip(): unquote(v.strip()) for k, v in pairs}
        passport = self._kest.BaggageManager.unpack(baggage.get)
        with self._lock:
            lineage = self._lineages[key] = _Lineage(passport)
            if passport.entries:
                last = self._kest.Passport._decode_payload(passport.entries[-1])
                lineage.tip = hashlib.sha256(passport.entries[-1].encode()).hexdigest()
                lineage.trust = int(last.get("trust_score", self.settings.initial_trust))
                lineage.taints = frozenset(last.get("taints", ()))
            return len(passport.entries)

    def state(self, key: str) -> dict[str, Any]:
        """A lineage's tip, trust score and taints, and its entries."""
        with self._lock:
            lineage = self._lineages.get(key)
            return {
                "key": key,
                "entries": list(lineage.passport.entries) if lineage else [],
                "chain_tip": (lineage.tip if lineage else None) or "0",
                "trust_score": lineage.trust if lineage and lineage.trust is not None else self.settings.initial_trust,
                "taints": sorted(lineage.taints) if lineage else [],
            }


class _DecisionCache:
    """A bounded stand-in for Kest's PolicyCache, which keeps every decision: Kest's Rego engine caches one
    per distinct context, and a long-running host sees endless distinct contexts."""

    def __init__(self, size: int = 1024) -> None:
        self._size = size
        self._entries: OrderedDict[str, Any] = OrderedDict()

    def get(self, key: str) -> Any:
        if key in self._entries:
            self._entries.move_to_end(key)
        return self._entries.get(key)

    def set(self, key: str, value: Any) -> None:
        self._entries[key] = value
        self._entries.move_to_end(key)
        while len(self._entries) > self._size:
            self._entries.popitem(last=False)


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


def _rule_matches(rule: TaintRule, event: KestEvent) -> bool:
    for key, globs in rule.match.items():
        value = event.subject.get(key)
        if value is None or not any(glob_match(g, value) for g in globs):
            return False
    return True


def _file_ref(ref: str, base: Path) -> Path:
    return (base / ref.removeprefix("file:")).resolve()


def _kest_entries(document: Mapping[str, Any]) -> Iterable[Mapping[str, Any]]:
    """The `with:` of every kest hook and guard entry of an agent or crew document, and the `with:` of every
    crew/v2 gate a kest handler decides."""
    for section in ("hooks", "guards"):
        for entries in (document.get(section) or {}).values():
            for entry in entries or ():
                if isinstance(entry, dict) and entry.get("handler") == "kest":
                    yield entry.get("with") or {}
    for workflow in (document.get("workflows") or {}).values():
        for gate in ((workflow or {}).get("gates") or {}).values():
            if isinstance(gate, dict) and "handler:kest" in (gate.get("by") or ()):
                yield gate.get("with") or {}


def _referenced_files(document: Mapping[str, Any]) -> Iterable[str]:
    """The agent files an agent or crew document references with `file:`: members, templates and agent tools."""
    holders = [*(document.get("members") or {}).values(), *(document.get("templates") or {}).values(), *(document.get("tools") or {}).values()]
    for holder in holders:
        if isinstance(holder, dict):
            for key in ("agent", "ref"):
                value = holder.get(key)
                if isinstance(value, str) and value.startswith("file:") and value.endswith((".yaml", ".yml")):
                    yield value
