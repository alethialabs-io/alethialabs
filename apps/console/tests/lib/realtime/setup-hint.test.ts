// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #7004: the create-a-team payer's `billing` hint. The statement is the producer's whole contract: it
// announces `billing` with NO org and the setup record's user as the owner (which routing.ts sends to
// `own:<payer>`), only for a subscription that has a setup record, and it never throws into the webhook.

import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ execute: vi.fn<(query: SQL) => Promise<unknown>>() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ getServiceDb: () => db }));

import { log } from "@/lib/observability/log";
import { emitSetupBillingHint } from "@/lib/realtime/setup-hint";

/** The SQL text and parameters of the one statement the hint ran. */
function statement(): { sql: string; params: unknown[] } {
	const query = db.execute.mock.calls[0]?.[0];
	if (!query) throw new Error("no statement was run");
	return new PgDialect().sqlToQuery(query);
}

beforeEach(() => {
	db.execute.mockReset();
});

describe("emitSetupBillingHint", () => {
	it("announces billing with no org, owned by the setup record's user, for that subscription only", () => {
		db.execute.mockResolvedValue([]);
		emitSetupBillingHint("sub_123");

		const { sql, params } = statement();
		const compact = sql.replace(/\s+/g, " ");
		expect(compact).toContain("public.emit_change('billing', NULL, NULL, s.user_id, NULL)");
		expect(compact).toContain("from public.pending_org_setups s");
		expect(compact).toContain("where s.subscription_id = $1");
		expect(params).toEqual(["sub_123"]);
	});

	it("a failed NOTIFY is logged and never thrown", async () => {
		const boom = new Error("db down");
		db.execute.mockRejectedValue(boom);
		const logged = vi.spyOn(log, "error").mockImplementation(() => {});

		expect(() => emitSetupBillingHint("sub_123")).not.toThrow();
		await vi.waitFor(() =>
			expect(logged).toHaveBeenCalledWith(expect.stringContaining("setup billing hint failed"), {
				subscription_id: "sub_123",
				err: boom,
			}),
		);
		logged.mockRestore();
	});

	it("a database that cannot even be reached is logged and never thrown", () => {
		const boom = new Error("no config");
		db.execute.mockImplementation(() => {
			throw boom;
		});
		const logged = vi.spyOn(log, "error").mockImplementation(() => {});

		expect(() => emitSetupBillingHint("sub_123")).not.toThrow();
		expect(logged).toHaveBeenCalledWith(expect.stringContaining("setup billing hint failed"), {
			subscription_id: "sub_123",
			err: boom,
		});
		logged.mockRestore();
	});
});
