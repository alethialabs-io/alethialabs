# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
"""The `migrate` job: applies the golden app's schema, then exits 0.

It runs on every deploy. It is idempotent, so a second run changes nothing, and it records the
commit that ran it so the proof can read which deploy migrated (G9).
"""

import sys

from app import common

DDL = """
CREATE TABLE IF NOT EXISTS golden_schema (
    version    integer PRIMARY KEY,
    commit     text        NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS golden_rows (
    id      bigserial PRIMARY KEY,
    note    text        NOT NULL,
    at      timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS heartbeats (
    id      bigserial PRIMARY KEY,
    commit  text        NOT NULL,
    at      timestamptz NOT NULL DEFAULT now()
);
"""


def main() -> int:
    """Apply the schema and record this commit against the schema version."""
    with common.pg_connect() as conn:
        conn.execute(DDL)
        conn.execute(
            "INSERT INTO golden_schema (version, commit) VALUES (%s, %s) "
            "ON CONFLICT (version) DO UPDATE SET commit = EXCLUDED.commit, applied_at = now()",
            (common.SCHEMA_VERSION, common.commit()),
        )
    print(f"golden-migrate: schema version {common.SCHEMA_VERSION} applied at commit {common.commit()}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
