"""The Kest runtime behind the kest handlers: the `Kest` object that checks policies, carries identity and
signs the lineage of each session.

Errors, event shapes, identity, compiled policies and lineage bookkeeping live in sibling modules
(`errors`, `events`, `identity`, `policy`, `lineage`); this module holds the orchestrating `Kest` class and
re-exports everything those modules define, so `from crewcompose_kest.runtime import X` keeps working for
every name this module used to define itself.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import threading
import uuid
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from ruamel.yaml import YAML

from .errors import KEST_INSTALL as KEST_INSTALL
from .errors import KestNotInstalledError, KestPolicyError, LineageError, require_kest
from .events import GateVerdict as GateVerdict
from .events import GuardOutcome, KestEvent, Verdict, _digest, plain
from .events import glob_match as glob_match
from .identity import SecretResolver, _PublicKey, _read_key, _signing_identity, _verifier
from .lineage import _CLASSIFICATIONS, _Lineage, _rule_matches
from .policy import _ENGINES, _cedar_safe, _DecisionCache, _file_ref, _kest_entries, _Policy, _referenced_files
from .settings import MATCH_KEYS as MATCH_KEYS
from .settings import KestSettings
from .settings import TaintRule as TaintRule


class Kest:
    """Checks crewcompose events against Kest policies and signs what happened into a Kest lineage.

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
                raise KestPolicyError(
                    f"the kest signing key needs secret {self.settings.signing_key}, which is not available"
                )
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
            raise KestPolicyError(
                f'policy "{ref}": say engine: rego or engine: cedar (the file is neither .rego nor .cedar)'
            )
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
        return GuardOutcome(verdict, f"Kest policy {policy.ref} ({policy.engine_name}): {reason}")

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
                trust = self._kest.DefaultTrustEvaluator().calculate(
                    origin_score if origin_score is not None else 100, [lineage.trust]
                )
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
                raise LineageError(
                    f"entry {payload.get('entry_id')} is signed by {principal!r}, whose key is not trusted"
                )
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
