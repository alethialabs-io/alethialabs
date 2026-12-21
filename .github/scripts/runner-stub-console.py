# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
"""Stub console for .github/workflows/runner-template-proof.yml.

Answers the calls a freshly started runner makes (apps/runner/internal/agent/api.go):
POST /api/runners/heartbeat, POST /api/jobs/claim and GET /api/runners/wake. Every heartbeat is
appended to the JSONL file given as the second argument as {runner_id, token_ok, version}. The token
itself is never written: it is compared with EXPECT_TOKEN from the environment.

Usage: python3 runner-stub-console.py <port> <heartbeats.jsonl>
"""

import hmac
import json
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(sys.argv[1])
LOG = sys.argv[2]
EXPECT_TOKEN = os.environ.get("EXPECT_TOKEN", "")


class Handler(BaseHTTPRequestHandler):
    """Routes the runner's three startup calls; everything else is a 404."""

    def _json(self, status, body):
        """Writes a JSON response."""
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        """Heartbeat (recorded), claim (no job) and the health probe."""
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        if self.path == "/healthz":
            self._json(200, {"ok": True})
        elif self.path == "/api/runners/heartbeat":
            try:
                version = json.loads(raw or b"{}").get("version")
            except ValueError:
                version = None
            token = self.headers.get("X-Runner-Token", "")
            row = {
                "runner_id": self.headers.get("X-Runner-ID", ""),
                "token_ok": bool(EXPECT_TOKEN) and hmac.compare_digest(token, EXPECT_TOKEN),
                "version": version,
            }
            with open(LOG, "a", encoding="utf-8") as f:
                f.write(json.dumps(row) + "\n")
            self._json(200, {"cancelled_job_ids": []})
        elif self.path == "/api/jobs/claim":
            self._json(200, {"job": None})
        else:
            self._json(404, {"error": "not found"})

    def do_GET(self):
        """The wake stream: one SSE comment, then close (the runner reconnects)."""
        if self.path == "/api/runners/wake":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(b": stub\n\n")
        else:
            self._json(404, {"error": "not found"})

    def log_message(self, fmt, *args):
        """Logs the request line only — never a header."""
        sys.stderr.write("%s %s\n" % (self.command, self.path))


ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
