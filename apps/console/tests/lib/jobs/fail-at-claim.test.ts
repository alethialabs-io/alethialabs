// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #9419 (PX-L5 finding px-l5-i1-claim-route-unguarded-fail): the claim route's refusals failed a
// just-claimed job on its id alone, so a cancel that landed in between was overwritten with FAILED.
// The write is now a compare-and-set (lib/jobs/fail-at-claim.ts). This pins the predicate as
// Postgres receives it — the id, status CLAIMED and the claiming runner, all three bound. What the
// route does when the compare-and-set flips nothing is pinned in
// tests/api/jobs/claim-runner-token.test.ts.

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { stillClaimedBy } from "@/lib/jobs/fail-at-claim";

const JOB = "0b8f8a52-3c1e-4d6b-9a77-5e2f1c3d4a10";
const RUNNER = "7c1d2e3f-4a5b-4c6d-8e9f-a0b1c2d3e4f5";

const dialect = new PgDialect();

/** The predicate as Postgres would receive it. */
function render(where: SQL | undefined): { sql: string; params: unknown[] } {
	if (!where) throw new Error("the predicate is empty");
	const q = dialect.sqlToQuery(where);
	return { sql: q.sql, params: q.params };
}

describe("stillClaimedBy — the claim-time failure's compare-and-set", () => {
	it("binds the job id, status CLAIMED and the claiming runner", () => {
		const { sql, params } = render(stillClaimedBy(JOB, RUNNER));
		expect(sql).toMatch(/"jobs"\."id" = \$1 and "jobs"\."status" = \$2 and "jobs"\."runner_id" = \$3/);
		expect(params).toEqual([JOB, "CLAIMED", RUNNER]);
	});
});
