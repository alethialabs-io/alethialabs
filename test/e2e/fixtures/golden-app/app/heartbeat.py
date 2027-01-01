# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
"""The `heartbeat` cron job: one row in Postgres and one object in the bucket per run.

G9 counts the rows: the cron job must have run at least twice. The object proves the cron job's
own binding to the bucket, not only the web service's.
"""

import sys
from datetime import datetime, timezone

from app import common


def main() -> int:
    """Write one heartbeat row and one heartbeat object, then exit 0."""
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    with common.pg_connect() as conn:
        row = conn.execute("INSERT INTO heartbeats (commit) VALUES (%s) RETURNING id", (common.commit(),)).fetchone()
    common.Bucket().put(f"heartbeat/{stamp}.txt", common.commit().encode("utf-8"))
    print(f"golden-heartbeat: row {row[0]} and object heartbeat/{stamp}.txt at commit {common.commit()}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
