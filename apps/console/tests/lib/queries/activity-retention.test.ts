// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #10688 (DECISIONS A-39): the Activity read is clamped to the plan's retention on the server, on every
// read path. The console page (rows AND facets, so a facet cannot count a row the list then hides) and
// the rpc procedure both go through `queryActivityPage`; the horizon comes from the caller's scope,
// never from the request. The CLI route and the export are held in tests/api/cli/activity-route.test.ts
// and tests/actions/activity.test.ts.

import { PgDialect } from "drizzle-orm/pg-core";
import { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mockChainDb, type RecordedChain } from "./_list-query-db";

const h = vi.hoisted(() => ({
	getServiceDb: vi.fn(),
	resolveEntitlements: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ getServiceDb: h.getServiceDb }));
vi.mock("@/lib/enterprise", () => ({ getEnterprise: () => ({ resolveEntitlements: h.resolveEntitlements }) }));

import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";
import { activityReadScopeOf, activityRetentionFloor, queryActivityPage } from "@/lib/queries/activity";
import { decodeKeysetCursor, encodeKeysetCursor } from "@/lib/queries/keyset";
import type { ResolvedScope } from "@/lib/authz/types";

const ORG = "org-1";
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2027-01-10T12:00:00.000Z");
const dialect = new PgDialect();

/** Entitlements whose only difference from community is the retention horizon. */
function withRetention(days: number) {
	return { ...COMMUNITY_ENTITLEMENTS, quotas: { ...COMMUNITY_ENTITLEMENTS.quotas, activityRetentionDays: days } };
}

/** Every awaited pass's WHERE, rendered with its parameters. */
function wheres(chains: RecordedChain[]): { sql: string; params: unknown[] }[] {
	return chains
		.filter((c) => c.awaited)
		.map((c) => c.argsOf("where")?.[0])
		.filter((w): w is SQL => w instanceof SQL)
		.map((w) => dialect.sqlToQuery(w));
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe("activityRetentionFloor", () => {
	it("is `days` before now", () => {
		expect(activityRetentionFloor(30, NOW).toISOString()).toBe(new Date(NOW.getTime() - 30 * DAY).toISOString());
	});

	it("falls back to the community horizon for a value that is not a positive whole number", () => {
		const community = new Date(NOW.getTime() - COMMUNITY_ENTITLEMENTS.quotas.activityRetentionDays * DAY).toISOString();
		for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(activityRetentionFloor(bad, NOW).toISOString()).toBe(community);
		}
	});
});

describe("activityReadScopeOf — the horizon comes from the caller's plan", () => {
	it("reads the entitlements resolved on the scope", async () => {
		const actor = { userId: "u", orgId: ORG, entitlements: withRetention(365) } satisfies ResolvedScope;
		await expect(activityReadScopeOf(actor)).resolves.toEqual({ orgId: ORG, retentionDays: 365 });
		expect(h.resolveEntitlements).not.toHaveBeenCalled();
	});

	it("resolves the org's plan when the scope carries none (a scope built outside getActiveScope)", async () => {
		h.resolveEntitlements.mockResolvedValue(withRetention(30));
		const actor = { userId: "u", orgId: ORG } satisfies ResolvedScope;
		await expect(activityReadScopeOf(actor)).resolves.toEqual({ orgId: ORG, retentionDays: 30 });
		expect(h.resolveEntitlements).toHaveBeenCalledWith(ORG);
	});

	it("is the community horizon when nothing resolves a plan", async () => {
		h.resolveEntitlements.mockResolvedValue(undefined);
		const actor = { userId: "u", orgId: ORG } satisfies ResolvedScope;
		await expect(activityReadScopeOf(actor)).resolves.toEqual({
			orgId: ORG,
			retentionDays: COMMUNITY_ENTITLEMENTS.quotas.activityRetentionDays,
		});
	});
});

describe("queryActivityPage — the rows and the facets are both clamped", () => {
	it("every pass of the first page carries the org and the horizon", async () => {
		const { db, chains } = mockChainDb([[], [], [], []]);
		h.getServiceDb.mockReturnValue(db);
		await queryActivityPage({ orgId: ORG, retentionDays: 30 }, {}, { limit: 50 }, NOW);

		const floor = new Date(NOW.getTime() - 30 * DAY).toISOString();
		const passes = wheres(chains);
		// The rows pass and the actor and event facet passes (the project pass runs only for a project).
		expect(passes.length).toBeGreaterThanOrEqual(3);
		for (const pass of passes) {
			expect(pass.sql).toMatch(/"authz_activity_log"\."ts" >= \$\d+/);
			expect(pass.params).toContain(ORG);
			expect(pass.params.map((p) => (p instanceof Date ? p.toISOString() : p))).toContain(floor);
		}
	});

	it("a later page (rows only) is clamped too", async () => {
		const { db, chains } = mockChainDb([[]]);
		h.getServiceDb.mockReturnValue(db);
		const cursor = decodeKeysetCursor(encodeKeysetCursor({ at: new Date(NOW.getTime() - DAY), id: "9" }), "integer");
		if (!cursor) throw new Error("the cursor did not round-trip");
		await queryActivityPage({ orgId: ORG, retentionDays: 7 }, {}, { limit: 50, cursor }, NOW);
		const [rows] = wheres(chains);
		expect(rows?.sql).toMatch(/"authz_activity_log"\."ts" >= \$\d+/);
	});

	it("a `from` older than the horizon cannot widen it: the horizon stays in the WHERE", async () => {
		const { db, chains } = mockChainDb([[], [], [], []]);
		h.getServiceDb.mockReturnValue(db);
		await queryActivityPage({ orgId: ORG, retentionDays: 7 }, { from: "2020-01-01T00:00:00.000Z" }, { limit: 50 }, NOW);
		const floor = new Date(NOW.getTime() - 7 * DAY).toISOString();
		for (const pass of wheres(chains)) {
			expect(pass.params.map((p) => (p instanceof Date ? p.toISOString() : p))).toContain(floor);
		}
	});
});
