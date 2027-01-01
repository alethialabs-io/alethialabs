// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GET /api/cli/activity — #10688 (DECISIONS A-39): the CLI reads no further back than the console.
// The org and the retention horizon are the authorized actor's (its plan), never the request's, and a
// refusal from the guard is the answer with nothing read.

import { PgDialect } from "drizzle-orm/pg-core";
import { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	where: [] as unknown[],
	rows: [] as unknown[],
	select: vi.fn(),
}));
vi.mock("@/lib/authz/guard", () => ({ authorizeCli: vi.fn() }));
vi.mock("@/lib/enterprise", () => ({ getEnterprise: () => null }));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => {
		h.select();
		const chain = {
			from: () => chain,
			leftJoin: () => chain,
			where: (w: unknown) => {
				h.where.push(w);
				return chain;
			},
			orderBy: () => chain,
			limit: async () => h.rows,
		};
		return { select: () => chain };
	},
}));

import { GET } from "@/app/api/cli/activity/route";
import { authorizeCli } from "@/lib/authz/guard";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";

const ORG = "11111111-1111-4111-8111-111111111111";
const DAY = 24 * 60 * 60 * 1000;
const dialect = new PgDialect();

/** The one WHERE the route built, rendered. */
function theWhere(): { sql: string; params: unknown[] } {
	expect(h.where).toHaveLength(1);
	const [w] = h.where;
	if (!(w instanceof SQL)) throw new Error("no WHERE");
	return dialect.sqlToQuery(w);
}

/** An actor in ORG whose plan keeps `days` of Activity. */
function actorKeeping(days: number) {
	return {
		userId: "u-1",
		orgId: ORG,
		credential: "cli_session" as const,
		entitlements: { ...COMMUNITY_ENTITLEMENTS, quotas: { ...COMMUNITY_ENTITLEMENTS.quotas, activityRetentionDays: days } },
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	h.where = [];
	h.rows = [];
});

describe("GET /api/cli/activity — the plan's retention", () => {
	it("scopes to the actor's org and clamps to its plan's horizon", async () => {
		vi.mocked(authorizeCli).mockResolvedValue({ actor: actorKeeping(30) } as never);
		const before = Date.now();
		const res = await GET(new Request(`http://x/api/cli/activity?org=someone-else`));
		expect(res.status).toBe(200);
		const { sql, params } = theWhere();
		expect(sql).toMatch(/"authz_activity_log"\."org_id" = \$\d+/);
		expect(sql).toMatch(/"authz_activity_log"\."ts" >= \$\d+/);
		expect(params).toContain(ORG);
		const floor = params.find((p): p is string => typeof p === "string" && p.includes("T"));
		const ms = floor ? Date.parse(floor) : Number.NaN;
		expect(ms).toBeGreaterThanOrEqual(before - 30 * DAY - 1000);
		expect(ms).toBeLessThanOrEqual(Date.now() - 30 * DAY + 1000);
	});

	it("falls back to the community horizon when the scope carries no plan and none resolves", async () => {
		const { entitlements: _drop, ...bare } = actorKeeping(365);
		vi.mocked(authorizeCli).mockResolvedValue({ actor: bare } as never);
		const before = Date.now();
		await GET(new Request("http://x/api/cli/activity"));
		const { params } = theWhere();
		const floor = params.find((p): p is string => typeof p === "string" && p.includes("T"));
		const days = COMMUNITY_ENTITLEMENTS.quotas.activityRetentionDays;
		expect(floor ? Date.parse(floor) : Number.NaN).toBeGreaterThanOrEqual(before - days * DAY - 1000);
	});

	it("reads nothing when the guard refuses", async () => {
		vi.mocked(authorizeCli).mockResolvedValue({ error: new Response(null, { status: 403 }) } as never);
		const res = await GET(new Request("http://x/api/cli/activity"));
		expect(res.status).toBe(403);
		expect(h.select).not.toHaveBeenCalled();
	});
});
