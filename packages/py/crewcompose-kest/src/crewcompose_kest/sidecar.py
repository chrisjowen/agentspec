"""The Kest sidecar: the kest handlers over local HTTP, for the TypeScript adapters (`@crewcompose/kest`).

    crewcompose-kest serve --bind examples/kest-crew/crew.yaml --port 8787

Endpoints (JSON in and out):

    GET  /healthz                     {ok, principal, kest}
    POST /v1/guard  {event, config}   {verdict, reason?}            the kest guard
    POST /v1/hook   {event, config}   {entry, chain_tip}            the kest hook
    POST /v1/gate   {request, config} {verdict, reason?}            the kest gate decider (crew/v2)
    GET  /v1/lineage/<key>            {key, entries, chain_tip, trust_score, taints}
    GET  /v1/lineage/<key>/verify     {ok, entries} or {ok: false, error}
    GET  /v1/lineage/<key>/baggage    {baggage, header}
    POST /v1/lineage/<key>/adopt      {baggage} -> {entries}
    GET  /v1/public-key               {principal, pem}

A failure is `{error}` with status 400 (a bad request, a policy that does not load) or 500. The TypeScript
guard treats any failure as a deny. It listens on 127.0.0.1 unless told otherwise: anything that can reach
it can sign entries as this workload.
"""

from __future__ import annotations

import argparse
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import unquote

from .runtime import Kest, KestEvent, KestNotInstalledError, KestPolicyError, LineageError
from .settings import KestSettings, KestSettingsError, load_settings


class KestRequestHandler(BaseHTTPRequestHandler):
    server: KestServer

    def log_message(self, format: str, *args: Any) -> None:
        if self.server.verbose:
            super().log_message(format, *args)

    def _send(self, status: int, body: dict[str, Any]) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length) or b"{}")
        if not isinstance(body, dict):
            raise ValueError("expected a JSON object")
        return body

    def _route(self, method: str) -> None:
        kest = self.server.kest
        parts = [unquote(p) for p in self.path.split("?", 1)[0].strip("/").split("/")]
        try:
            if method == "GET" and parts == ["healthz"]:
                from kest.core import version

                return self._send(200, {"ok": True, "principal": kest.principal, "kest": version()})
            if method == "GET" and parts == ["v1", "public-key"]:
                return self._send(200, {"principal": kest.principal, "pem": kest.public_key_pem()})
            if method == "POST" and parts == ["v1", "guard"]:
                body = self._body()
                outcome = kest.check(KestEvent.from_json(body["event"]), body.get("config") or {})
                return self._send(
                    200, {"verdict": outcome.verdict, **({"reason": outcome.reason} if outcome.reason else {})}
                )
            if method == "POST" and parts == ["v1", "hook"]:
                body = self._body()
                event = KestEvent.from_json(body["event"])
                entry = kest.record(event, body.get("config") or {})
                return self._send(200, {"entry": entry, "chain_tip": kest.state(event.lineage_key)["chain_tip"]})
            if method == "POST" and parts == ["v1", "gate"]:
                body = self._body()
                return self._send(200, kest.decide(body["request"], body.get("config") or {}))
            if len(parts) >= 3 and parts[:2] == ["v1", "lineage"]:
                key, action = parts[2], parts[3] if len(parts) > 3 else None
                if method == "GET" and action is None:
                    return self._send(200, kest.state(key))
                if method == "GET" and action == "verify":
                    try:
                        return self._send(200, {"ok": True, "entries": kest.verify(key)})
                    except LineageError as error:
                        return self._send(200, {"ok": False, "error": str(error)})
                if method == "GET" and action == "baggage":
                    return self._send(200, {"baggage": kest.baggage(key), "header": kest.baggage_header(key)})
                if method == "POST" and action == "adopt":
                    return self._send(200, {"entries": kest.adopt(key, self._body().get("baggage") or {})})
            return self._send(404, {"error": f"no route for {method} {self.path}"})
        except (KeyError, ValueError, KestPolicyError, KestNotInstalledError) as error:
            message = f"missing {error}" if isinstance(error, KeyError) else str(error)
            return self._send(400, {"error": message})
        except Exception as error:
            return self._send(500, {"error": f"{type(error).__name__}: {error}"})

    def do_GET(self) -> None:
        self._route("GET")

    def do_POST(self) -> None:
        self._route("POST")


class KestServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, kest: Kest, host: str = "127.0.0.1", port: int = 8787, *, verbose: bool = False) -> None:
        self.kest = kest
        self.verbose = verbose
        super().__init__((host, port), KestRequestHandler)

    @property
    def url(self) -> str:
        host, port = self.server_address[:2]
        return f"http://{host}:{port}"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="crewcompose-kest", description="The kest handlers for crewcompose, over local HTTP."
    )
    commands = parser.add_subparsers(dest="command", required=True)
    serve = commands.add_parser("serve", help="Run the Kest sidecar.")
    serve.add_argument("--host", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=8787, help="0 picks a free port (printed on start).")
    serve.add_argument(
        "--root", default=".", help="Where unbound policy references resolve (default: the current directory)."
    )
    serve.add_argument(
        "--bind",
        action="append",
        default=[],
        metavar="FILE",
        help="An agent or crew file whose kest policies resolve against it (repeatable).",
    )
    serve.add_argument(
        "--settings",
        metavar="FILE",
        help="A YAML file with a top-level kest: block (an agent file that declares kest@1 will do).",
    )
    serve.add_argument("--verbose", action="store_true", help="Log every request.")
    args = parser.parse_args(argv)

    try:
        settings = load_settings(args.settings) if args.settings else KestSettings()
        kest = Kest(settings, root=args.root)
        for file in args.bind:
            kest.bind(Path(file))
    except (KestNotInstalledError, KestPolicyError, KestSettingsError, OSError) as error:
        print(f"crewcompose-kest: {error}", file=sys.stderr)
        return 2
    server = KestServer(kest, args.host, args.port, verbose=args.verbose)
    print(f"crewcompose-kest listening on {server.url} as {kest.principal}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
