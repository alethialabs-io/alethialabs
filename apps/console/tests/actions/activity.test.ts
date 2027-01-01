// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Mocked-boundary tests for the Activity reads (`activity.page` / `activity.permissions`, whose bodies
// moved to lib/rpc/procedures/activity.ts in #6129) and the CSV export action: stub currentActor +
// entitlements + a thenable drizzle chain, and spy the drizzle operators (kept otherwise real) so we
// can assert the keyset `limit+1` pagination math and that each filter adds the expected WHERE
// condition. The export is a `defineAction`: its refusals are results, not throws. The export is
// performed by the ee/ activity export port; here a stand-in port forwards to the reader the action
// hands it, and the real port and its gate are ee/src/ports.test.ts.

import type { ActivityExportPort } from "@alethia/enterprise-api";
import { beforeEach, describe, expect, it, vi } from "vitest";

const enterprise = vi.hoisted(() => {
	const state: { port: ActivityExportPort | null } = { port: null };
	return state;
});

vi.mock("@/lib/authz/guard", () => ({ authorize: vi.fn(), currentActor: vi.fn() }));
vi.mock("@/lib/authz", () => ({ getPdp: vi.fn() }));
vi.mock("@/lib/authz/entitlements", () => ({ getEntitlements: vi.fn() }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
// Only the port is replaced; the rest of the loader stays real, as it was before the port existed.
vi.mock("@/lib/enterprise", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/enterprise")>()),
	getActivityExportPort: () => enterprise.port,
}));

// Keep drizzle real, but spy the operators the action builds its WHERE from.
vi.mock("drizzle-orm", async (importOriginal) => {
	const actual = await importOriginal<typeof import("drizzle-orm")>();
	return {
		...actual,
		eq: vi.fn(actual.eq),
		lt: vi.fn(actual.lt),
		gte: vi.fn(actual.gte),
		lte: vi.fn(actual.lte),
		inArray: vi.fn(actual.inArray),
		ilike: vi.fn(actual.ilike),
		or: vi.fn(actual.or),
		and: vi.fn(actual.and),
	};
});

import { eq, gte, ilike, inArray, lt, lte, or } from "drizzle-orm";
import { getActivityExportCsv } from "@/app/server/actions/activity";
import { decodeKeysetCursor } from "@/lib/queries/keyset";
import {
	readActivityPage as getActivityLog,
	readActivityPermissions as getActivityPermissions,
} from "@/lib/rpc/procedures/activity";
import { getPdp } from "@/lib/authz";
import { getEntitlements } from "@/lib/authz/entitlements";
import { authorize, currentActor } from "@/lib/authz/guard";
import type { Action } from "@/lib/authz/registry";
import { ForbiddenError, type ResourceRef } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";

interface DbRow {
	id: number;
	actorId: string;
	actorName: string | null;
	actorEmail: string | null;
	actorImage: string | null;
	actorUsername: string | null;
	action: string;
	resourceType: string;
	resourceId: string | null;
	decision: boolean;
	reason: string | null;
	ts: Date;
}

/** A drizzle-ish chain that resolves to `rows` and records the limit it was asked for. */
function mockDb(rows: DbRow[]) {
	const calls: { limit?: number } = {};
	const db: Record<string, unknown> = {};
	Object.assign(db, {
		select: () => db,
		from: () => db,
		leftJoin: () => db,
		innerJoin: () => db,
		where: () => db,
		groupBy: () => db,
		orderBy: () => db,
		limit: (n: number) => {
			calls.limit = n;
			return db;
		},
		then: (resolve: (v: unknown) => void) => resolve(rows),
	});
	vi.mocked(getServiceDb).mockReturnValue(db as never);
	return calls;
}

function dbRow(over: Partial<DbRow> = {}): DbRow {
	return {
		id: 1,
		actorId: "u-1",
		actorName: "Boris",
		actorEmail: "boris@x.io",
		actorImage: null,
		actorUsername: null,
		action: "create",
		resourceType: "project",
		resourceId: "project-1",
		decision: true,
		reason: null,
		ts: new Date("2026-06-20T10:00:00.000Z"),
		...over,
	};
}

/** A PDP stub: `enforce` throws ForbiddenError for the actions in `denied`; `can` answers the same. */
function mockPdp(denied: readonly Action[] = []) {
	const pdp = {
		enforce: vi.fn(async (_actor: unknown, action: Action, resource: ResourceRef) => {
			if (denied.includes(action)) throw new ForbiddenError(action, resource, "no grant");
		}),
		can: vi.fn(async (_actor: unknown, action: Action) => ({
			allowed: !denied.includes(action),
		})),
	};
	vi.mocked(getPdp).mockReturnValue(pdp as never);
	return pdp;
}

/**
 * A stand-in for the entitled ee/ port: it reads the log through the action's reader with `limit`
 * and answers one line per entry, so a case can see what the reader returned.
 */
function forwardingPort(limit = 10_000): ActivityExportPort {
	return {
		exportCsv: async (input, ctx) => {
			const entries = await ctx.readEntries({ organizationId: input.organizationId, limit });
			return { ok: true, value: ["header", ...entries.map((e) => `${e.action},${e.decision ? "allow" : "deny"}`)].join("\n") };
		},
	};
}

/** The caller: org-1, with its plan's entitlements resolved on the scope (as getActiveScope does). */
const ACTOR = { orgId: "org-1", entitlements: COMMUNITY_ENTITLEMENTS };

beforeEach(() => {
	vi.clearAllMocks();
	enterprise.port = forwardingPort();
	// #10688: the read is clamped to the plan's retention, read off the scope's resolved entitlements.
	vi.mocked(currentActor).mockResolvedValue(ACTOR as never);
	vi.mocked(authorize).mockResolvedValue(ACTOR as never);
	mockPdp();
});

// #3932: the console read the whole org log for ANY member while the CLI route refused them.
describe("activity.page — authorization", () => {
	it("enforces activity:view_activity on the activity resource", async () => {
		mockDb([dbRow()]);
		await getActivityLog({});
		expect(vi.mocked(authorize)).toHaveBeenCalledWith("view_activity", { type: "activity" });
	});

	it("reads nothing when the permission is refused", async () => {
		vi.mocked(authorize).mockRejectedValue(
			new ForbiddenError("view_activity", { type: "activity" }, "no grant"),
		);
		const db = vi.fn();
		vi.mocked(getServiceDb).mockImplementation(db);
		await expect(getActivityLog({})).rejects.toBeInstanceOf(ForbiddenError);
		expect(db).not.toHaveBeenCalled();
	});
});

describe("activity.page — pagination (the shared keyset contract, LST-10 #7492)", () => {
	it("returns no cursor when the page isn't full and stringifies ids + ISO timestamps", async () => {
		mockDb([dbRow({ id: 2 }), dbRow({ id: 1 })]);
		const page = await getActivityLog({});
		expect(page.nextCursor).toBeNull();
		expect(page.rows).toHaveLength(2);
		expect(page.rows[0]).toMatchObject({ id: "2", ts: "2026-06-20T10:00:00.000Z" });
	});

	it("fetches limit+1 and mints the next cursor from the last kept row's (ts, id)", async () => {
		// limit 2 → fetch 3; the extra row signals a further page.
		const calls = mockDb([dbRow({ id: 5 }), dbRow({ id: 4 }), dbRow({ id: 3 })]);
		const page = await getActivityLog({}, { limit: 2 });
		expect(calls.limit).toBe(3);
		expect(page.rows.map((r) => r.id)).toEqual(["5", "4"]);
		expect(decodeKeysetCursor(page.nextCursor ?? "", "integer")).toEqual({
			at: "2026-06-20T10:00:00.000Z",
			id: "4",
		});
	});

	it("applies the cursor as one row-value predicate, never the old id-only bound", async () => {
		mockDb([dbRow()]);
		await getActivityLog({}, { limit: 50, cursor: { at: "2026-06-20T10:00:00.000Z", id: "10" } });
		expect(vi.mocked(lt)).not.toHaveBeenCalled();
	});

	it("always scopes by org and defaults the page size to 50 (+1)", async () => {
		const calls = mockDb([dbRow()]);
		await getActivityLog({});
		expect(vi.mocked(eq)).toHaveBeenCalled(); // org scope
		expect(calls.limit).toBe(51);
	});
});

describe("activity.page — filters", () => {
	it("adds IN conditions for actor / resource-type / resource-id filters", async () => {
		mockDb([dbRow()]);
		await getActivityLog({
			actorIds: ["u-1"],
			resourceTypes: ["project"],
			resourceIds: ["z-1"],
		});
		expect(vi.mocked(inArray)).toHaveBeenCalledTimes(3);
	});

	it("adds a date range when from/to are given", async () => {
		mockDb([dbRow()]);
		await getActivityLog({ from: "2026-06-01T00:00:00.000Z", to: "2026-06-30T00:00:00.000Z" });
		expect(vi.mocked(gte)).toHaveBeenCalled();
		expect(vi.mocked(lte)).toHaveBeenCalled();
	});

	it("adds an ILIKE OR-group for search", async () => {
		mockDb([dbRow()]);
		await getActivityLog({ search: "deploy" });
		expect(vi.mocked(ilike)).toHaveBeenCalled();
		expect(vi.mocked(or)).toHaveBeenCalled();
	});

	it("constrains the decision only when it is a boolean", async () => {
		// eq fires for the leftJoin + org scope regardless; a decision filter adds one more.
		mockDb([dbRow()]);
		await getActivityLog({ decision: null });
		const baseline = vi.mocked(eq).mock.calls.length;
		vi.mocked(eq).mockClear();

		mockDb([dbRow()]);
		await getActivityLog({ decision: false });
		expect(vi.mocked(eq).mock.calls.length).toBe(baseline + 1);
	});
});

describe("getActivityExportCsv", () => {
	it("rejects callers without the activityExport entitlement, before asking the PDP", async () => {
		vi.mocked(getEntitlements).mockReturnValue({ activityExport: false } as never);
		const pdp = mockPdp();
		await expect(getActivityExportCsv()).resolves.toMatchObject({
			ok: false,
			error: { kind: "entitlement", feature: "activityExport", message: expect.stringMatching(/Enterprise/) },
		});
		// An allowed export_activity is RECORDED, so enforcing first would log an export that
		// was then refused.
		expect(pdp.enforce).not.toHaveBeenCalled();
	});

	it("enforces activity:export_activity for an entitled caller", async () => {
		vi.mocked(getEntitlements).mockReturnValue({ activityExport: true } as never);
		const pdp = mockPdp();
		mockDb([dbRow()]);
		await getActivityExportCsv();
		expect(pdp.enforce).toHaveBeenCalledWith(
			ACTOR,
			"export_activity",
			{ type: "activity" },
		);
	});

	it("exports nothing when an entitled caller lacks export_activity (#3932)", async () => {
		vi.mocked(getEntitlements).mockReturnValue({ activityExport: true } as never);
		mockPdp(["export_activity"]);
		const db = vi.fn();
		vi.mocked(getServiceDb).mockImplementation(db);
		await expect(getActivityExportCsv()).resolves.toMatchObject({ ok: false, error: { kind: "forbidden" } });
		expect(db).not.toHaveBeenCalled();
	});

	it("hands the port core's reader for the addressed org, and answers the port's document", async () => {
		vi.mocked(getEntitlements).mockReturnValue({ activityExport: true } as never);
		enterprise.port = forwardingPort(25);
		const calls = mockDb([dbRow({ id: 1, action: "deploy", decision: false, reason: "nope" })]);
		const result = await getActivityExportCsv();
		if (!result.ok) throw new Error("the export was refused");
		expect(result.data.split("\n")).toEqual(["header", "deploy,deny"]);
		expect(calls.limit).toBe(25);
		expect(vi.mocked(eq)).toHaveBeenCalledWith(expect.anything(), "org-1");
	});

	it("answers the upsell, before asking the PDP, when no enterprise module provides the port", async () => {
		vi.mocked(getEntitlements).mockReturnValue({ activityExport: true } as never);
		enterprise.port = null;
		const pdp = mockPdp();
		const db = vi.fn();
		vi.mocked(getServiceDb).mockImplementation(db);
		await expect(getActivityExportCsv()).resolves.toMatchObject({
			ok: false,
			error: { kind: "entitlement", feature: "activityExport", message: "Activity export requires an Enterprise license." },
		});
		expect(pdp.enforce).not.toHaveBeenCalled();
		expect(db).not.toHaveBeenCalled();
	});

	it("answers the port's own refusal, and reads nothing", async () => {
		vi.mocked(getEntitlements).mockReturnValue({ activityExport: true } as never);
		const message = "Activity export requires an Enterprise license.";
		enterprise.port = {
			exportCsv: async () => ({ ok: false, refusal: { reason: "not-entitled", capability: "activityExport", message } }),
		};
		const db = vi.fn();
		vi.mocked(getServiceDb).mockImplementation(db);
		await expect(getActivityExportCsv()).resolves.toMatchObject({
			ok: false,
			error: { kind: "entitlement", feature: "activityExport", message },
		});
		expect(db).not.toHaveBeenCalled();
	});

	it("answers a port's not-found refusal as not-found", async () => {
		vi.mocked(getEntitlements).mockReturnValue({ activityExport: true } as never);
		enterprise.port = {
			exportCsv: async () => ({
				ok: false,
				refusal: { reason: "not-found", capability: "activityExport", message: "Organization not found" },
			}),
		};
		await expect(getActivityExportCsv()).resolves.toMatchObject({
			ok: false,
			error: { kind: "not-found", message: "Organization not found" },
		});
	});
});

describe("activity.permissions", () => {
	it("answers both decisions through can(), which records nothing", async () => {
		const pdp = mockPdp(["export_activity"]);
		vi.mocked(getEntitlements).mockReturnValue({ activityExport: true } as never);
		await expect(getActivityPermissions()).resolves.toEqual({
			canView: true,
			canExport: false,
			exportEntitled: true,
		});
		expect(pdp.can).toHaveBeenCalledWith(ACTOR, "view_activity", {
			type: "activity",
		});
		expect(pdp.enforce).not.toHaveBeenCalled();
	});

	it("reports a caller with neither permission", async () => {
		mockPdp(["view_activity", "export_activity"]);
		vi.mocked(getEntitlements).mockReturnValue({ activityExport: false } as never);
		await expect(getActivityPermissions()).resolves.toEqual({
			canView: false,
			canExport: false,
			exportEntitled: false,
		});
	});
});

// #10688 (DECISIONS A-39): the export reads no further back than the plan's retention, and the reader
// it hands the port answers nothing for an organization other than the caller's — whatever the port
// asks for, the export never reads across orgs.
describe("getActivityExportCsv — the plan's retention and the caller's org", () => {
	const DAY = 24 * 60 * 60 * 1000;

	it("clamps the export to the plan's retention horizon", async () => {
		vi.mocked(getEntitlements).mockReturnValue({ activityExport: true } as never);
		const before = Date.now();
		mockDb([dbRow()]);
		const result = await getActivityExportCsv();
		expect(result.ok).toBe(true);
		const floors = vi.mocked(gte).mock.calls.map(([, v]) => v).filter((v): v is Date => v instanceof Date);
		expect(floors).toHaveLength(1);
		const days = COMMUNITY_ENTITLEMENTS.quotas.activityRetentionDays;
		expect(floors[0]?.getTime()).toBeGreaterThanOrEqual(before - days * DAY - 1000);
		expect(floors[0]?.getTime()).toBeLessThanOrEqual(Date.now() - days * DAY + 1000);
	});

	it("a wider plan reads further back", async () => {
		vi.mocked(getEntitlements).mockReturnValue({ activityExport: true } as never);
		const wide = { ...COMMUNITY_ENTITLEMENTS, quotas: { ...COMMUNITY_ENTITLEMENTS.quotas, activityRetentionDays: 365 } };
		vi.mocked(currentActor).mockResolvedValue({ orgId: "org-1", entitlements: wide } as never);
		mockDb([dbRow()]);
		await getActivityExportCsv();
		const floor = vi.mocked(gte).mock.calls.map(([, v]) => v).find((v): v is Date => v instanceof Date);
		expect(Date.now() - (floor?.getTime() ?? 0)).toBeGreaterThan(364 * DAY);
	});

	it("reads nothing when the port asks for another organization's entries", async () => {
		vi.mocked(getEntitlements).mockReturnValue({ activityExport: true } as never);
		let handed: readonly unknown[] = ["unset"];
		enterprise.port = {
			exportCsv: async (_input, ctx) => {
				handed = await ctx.readEntries({ organizationId: "org-other", limit: 10 });
				return { ok: true, value: "header" };
			},
		};
		const db = vi.fn();
		vi.mocked(getServiceDb).mockImplementation(db);
		await getActivityExportCsv();
		expect(handed).toEqual([]);
		expect(db).not.toHaveBeenCalled();
	});
});
