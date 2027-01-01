# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
"""The `web` deployment of the golden app: an HTTP server on port 8080.

Routes (the proof run reads every one of them; their shapes are pinned by
test/e2e/golden_pure_test.go against test/e2e/golden.go's parser):

  GET  /healthz          200 {"ok": true, "commit": ...} — 500 when release.BROKEN (G11)
  GET  /healthz?deep=1   writes and reads a row in Postgres, sets and gets a key in Redis, puts and
                         gets an object in the bucket; 200 when all three succeed, 503 otherwise.
                         The JSON body names each result, the running commit, the heartbeat count
                         (G9), whether the migration ran, and the SHA-256 of GOLDEN_SECRET (never the
                         value). A plain 200 is not enough: the run reads the body (G8).
  GET  /readyz           200 once the process serves; the readiness half of the split probes
  GET  /emit?token=T     prints one line `golden-emit token=T commit=C` to stdout (G12 logs)
  POST /crash?token=S    prints `golden-crash commit=C` and exits 3, when S equals GOLDEN_SECRET
                         (G12: the previous container's last line must stay readable)
"""

import json
import os
import re
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from app import common, release

TOKEN_RE = re.compile(r"^[A-Za-z0-9-]{1,64}$")


def deep_check() -> tuple[bool, dict]:
    """Run the three round trips and return (all ok, the body to serve)."""
    checks: dict[str, dict] = {}
    heartbeats = None
    migrated = False

    try:
        token = common.new_token()
        with common.pg_connect() as conn:
            row = conn.execute("INSERT INTO golden_rows (note) VALUES (%s) RETURNING id", (token,)).fetchone()
            back = conn.execute("SELECT note FROM golden_rows WHERE id = %s", (row[0],)).fetchone()
            heartbeats = conn.execute("SELECT count(*) FROM heartbeats").fetchone()[0]
            migrated = conn.execute(
                "SELECT count(*) FROM golden_schema WHERE version = %s", (common.SCHEMA_VERSION,)
            ).fetchone()[0] == 1
        checks["postgres"] = {"ok": back is not None and back[0] == token}
    except Exception as exc:  # noqa: BLE001 — the type is the report; the message may carry a host
        checks["postgres"] = {"ok": False, "error": type(exc).__name__}

    try:
        token = common.new_token()
        client = common.redis_client()
        client.set(f"golden:healthz:{token}", token, ex=60)
        got = client.get(f"golden:healthz:{token}")
        checks["redis"] = {"ok": got is not None and got.decode("utf-8") == token}
    except Exception as exc:  # noqa: BLE001
        checks["redis"] = {"ok": False, "error": type(exc).__name__}

    try:
        token = common.new_token()
        bucket = common.Bucket()
        key = f"healthz/{token}.txt"
        bucket.put(key, token.encode("utf-8"))
        got = bucket.get(key).decode("utf-8")
        bucket.delete(key)
        checks["bucket"] = {"ok": got == token}
    except Exception as exc:  # noqa: BLE001
        checks["bucket"] = {"ok": False, "error": type(exc).__name__}

    ok = all(c["ok"] for c in checks.values())
    body = {
        "ok": ok,
        "service": "web",
        "commit": common.commit(),
        "checks": checks,
        "heartbeats": heartbeats,
        "migrated": migrated,
        "secret_sha256": common.secret_sha256(),
    }
    return ok, body


class Handler(BaseHTTPRequestHandler):
    """The golden app's routes."""

    server_version = "golden-app"

    def _json(self, code: int, body: dict) -> None:
        """Write one JSON response."""
        data = json.dumps(body, sort_keys=True).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:  # noqa: N802 — the stdlib's name
        """Serve the read routes."""
        url = urlparse(self.path)
        query = parse_qs(url.query)
        if url.path == "/healthz":
            if release.BROKEN:
                self._json(500, {"ok": False, "commit": common.commit(), "reason": "release.BROKEN"})
                return
            if query.get("deep") == ["1"]:
                ok, body = deep_check()
                self._json(200 if ok else 503, body)
                return
            self._json(200, {"ok": True, "commit": common.commit()})
            return
        if url.path == "/readyz":
            self._json(200, {"ok": True})
            return
        if url.path == "/emit":
            token = (query.get("token") or [""])[0]
            if not TOKEN_RE.match(token):
                self._json(400, {"ok": False, "reason": "token must match [A-Za-z0-9-]{1,64}"})
                return
            print(f"golden-emit token={token} commit={common.commit()}", flush=True)
            self._json(200, {"ok": True, "token": token})
            return
        self._json(404, {"ok": False})

    def do_POST(self) -> None:  # noqa: N802
        """Serve the crash route, guarded by the secret."""
        url = urlparse(self.path)
        if url.path != "/crash":
            self._json(404, {"ok": False})
            return
        token = (parse_qs(url.query).get("token") or [""])[0]
        secret = os.environ.get("GOLDEN_SECRET", "")
        if not secret or token != secret:
            self._json(403, {"ok": False})
            return
        print(f"golden-crash commit={common.commit()}", flush=True)
        sys.stdout.flush()
        os._exit(3)

    def log_message(self, format: str, *args) -> None:  # noqa: A002 — the stdlib's signature
        """Log the method and path only: a query string can carry the crash token."""
        print(f"golden-web {self.command} {urlparse(self.path).path}", flush=True)


def main() -> None:
    """Serve on PORT (default 8080) until killed."""
    port = int(os.environ.get("PORT", "8080"))
    print(f"golden-web: serving on :{port} at commit {common.commit()}", flush=True)
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()


if __name__ == "__main__":
    main()
