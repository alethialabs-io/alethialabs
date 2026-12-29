// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Who recorded an exception is named only when they are a member of the job's own organization: the
// join reads the person `verify_override.by` names through that org's membership, with every column
// qualified, so the subquery stays tied to the outer job row.

import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { waiverOwnerJoin } from "@/lib/queries/evidence";

describe("the exception owner's name", () => {
	it("is read through the job's organization membership, with qualified columns", () => {
		if (!waiverOwnerJoin) throw new Error("the join is always defined");
		const { sql } = new PgDialect().sqlToQuery(waiverOwnerJoin);
		expect(sql).toContain(`"waiver_owner"."id"::text = ("jobs"."verify_override" ->> 'by')`);
		expect(sql).toContain(`exists (select 1 from "member" where "member"."userId" = "waiver_owner"."id" and "member"."organizationId" = "jobs"."org_id")`);
	});
});
