// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The sweeps leave a demo-marked organization's accounts alone only on a sandbox env: ALETHIA_SANDBOX=1
// in a process that is not a production build. Anywhere else they add no condition at all.

import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { notDemoAccount, sweepsSkipDemoAccounts } from "@/lib/cloud-providers/demo-sweep";

describe("the sweeps on demo-seeded accounts", () => {
	it("skip them only on a sandbox env that is not a production build", () => {
		expect(sweepsSkipDemoAccounts({ ALETHIA_SANDBOX: "1", NODE_ENV: "development" })).toBe(true);
		expect(sweepsSkipDemoAccounts({ ALETHIA_SANDBOX: "1", NODE_ENV: "production" })).toBe(false);
		expect(sweepsSkipDemoAccounts({ NODE_ENV: "development" })).toBe(false);
		expect(sweepsSkipDemoAccounts({ ALETHIA_SANDBOX: "true", NODE_ENV: "development" })).toBe(false);
	});

	it("add no condition anywhere else, and on a sandbox leave out a demo-marked organization's accounts", () => {
		expect(notDemoAccount(false)).toBeUndefined();
		const cond = notDemoAccount(true);
		if (!cond) throw new Error("a sandbox adds the condition");
		const { sql } = new PgDialect().sqlToQuery(cond);
		expect(sql).toContain(`not exists (select 1 from "organization" where "organization"."id" = "cloud_identities"."org_id"`);
		expect(sql).toContain(`like '%"demo":true%'`);
	});
});
