// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The test-organization operations (#7985). What must hold: a live paid subscription at any
// provider refuses both the flag and every switch, and nothing is written past the refusal; a
// switch reaches the plan write ONLY through `setOrgPlan` (the Early Access grant's off-provider
// write) and only for a flagged organization; every act is bracketed by an attempt row and a result
// row in platform_audit, with the staff email the caller verified. The database is a recording
// fake: it answers the reads these operations make and records every write.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiTier } from "@/lib/billing/ai-plan";
import { organization, platformAudit, testOrganization } from "@/lib/db/schema";
import type { BillingPlan, BillingStatus } from "@/lib/db/schema/enums";

/** What the fake database answers, and what it was asked to write. */
const fake = vi.hoisted(() => ({
	flagged: true,
	orgExists: true,
	writes: [] as Array<{ op: "insert" | "update" | "delete"; table: unknown; row?: unknown; inTx?: boolean }>,
	/** The transaction handle the last `transaction()` call passed its callback. */
	tx: null as unknown,
}));

/** A select chain ending in `.limit()`, answering by table. */
function selectChain() {
	let table: unknown;
	const chain = {
		from(t: unknown) {
			table = t;
			return chain;
		},
		where() {
			return chain;
		},
		async limit() {
			if (table === testOrganization) return fake.flagged ? [{ id: "org-1", usage: "near" }] : [];
			if (table === organization) return fake.orgExists ? [{ id: "org-1" }] : [];
			return [];
		},
	};
	return chain;
}

/** A database handle; `inTx` marks the one a transaction callback receives. */
function fakeDb(inTx: boolean): Record<string, unknown> {
	const db: Record<string, unknown> = {
		select: () => selectChain(),
		insert: (table: unknown) => ({
			values: (row: unknown) => {
				fake.writes.push({ op: "insert", table, row, inTx });
				return Object.assign(Promise.resolve(), { onConflictDoNothing: () => Promise.resolve() });
			},
		}),
		update: (table: unknown) => ({
			set: (row: unknown) => ({
				where: async () => {
					fake.writes.push({ op: "update", table, row, inTx });
				},
			}),
		}),
		delete: (table: unknown) => ({
			where: async () => {
				fake.writes.push({ op: "delete", table, inTx });
			},
		}),
		transaction: async (cb: (tx: unknown) => Promise<unknown>) => {
			const tx = fakeDb(true);
			fake.tx = tx;
			return cb(tx);
		},
	};
	return db;
}

vi.mock("@/lib/db", () => ({ getServiceDb: () => fakeDb(false) }));

const deps = vi.hoisted(() => ({
	getOrgBilling: vi.fn(),
	countBillableSeats: vi.fn(),
	setOrgPlan: vi.fn(),
	emitUsageHint: vi.fn(),
}));
vi.mock("@/lib/billing/queries", () => ({ getOrgBilling: deps.getOrgBilling }));
vi.mock("@/lib/billing/seats", () => ({ countBillableSeats: deps.countBillableSeats }));
vi.mock("@/lib/platform/provision", () => ({ setOrgPlan: deps.setOrgPlan }));
vi.mock("@/lib/realtime/usage-hint", () => ({ emitUsageHint: deps.emitUsageHint }));

import {
	liveProviderSubscription,
	setTestOrgFlag,
	switchTestOrg,
	TestOrgRefusal,
	testOrgState,
} from "@/lib/test-org/operations";

const ORG = "org-1";
const ACTOR = { email: "staff@alethialabs.io", reason: "QA" };

/** The billing-row columns these operations read. */
interface BillingRow {
	plan: BillingPlan;
	status: BillingStatus;
	aiTier: AiTier;
	aiSubscriptionStatus: BillingStatus;
	stripeSubscriptionId: string | null;
	paddleSubscriptionId: string | null;
	aiStripeSubscriptionId: string | null;
	aiPaddleSubscriptionId: string | null;
	billingProvider: null;
	currentPeriodStart: Date | null;
	currentPeriodEnd: Date | null;
}

/** A billing row with no subscription, overridable. */
function billing(over: Partial<BillingRow> = {}): BillingRow {
	return {
		plan: "community",
		status: "none",
		aiTier: "ai_free",
		aiSubscriptionStatus: "none",
		stripeSubscriptionId: null,
		paddleSubscriptionId: null,
		aiStripeSubscriptionId: null,
		aiPaddleSubscriptionId: null,
		billingProvider: null,
		currentPeriodStart: null,
		currentPeriodEnd: null,
		...over,
	};
}

/** The platform_audit rows written, as `phase:outcome`. */
function auditTrail(): string[] {
	return fake.writes
		.filter((w) => w.op === "insert" && w.table === platformAudit)
		.map((w) => {
			const row = w.row as { phase: string; outcome?: string; actorEmail: string; action: string };
			expect(row.actorEmail).toBe(ACTOR.email);
			return `${row.action}:${row.phase}${row.outcome ? `:${row.outcome}` : ""}`;
		});
}

/** The writes to test_organization. */
function testRowWrites() {
	return fake.writes.filter((w) => w.table === testOrganization);
}

beforeEach(() => {
	fake.flagged = true;
	fake.orgExists = true;
	fake.writes = [];
	fake.tx = null;
	deps.getOrgBilling.mockResolvedValue(billing());
	deps.countBillableSeats.mockResolvedValue(3);
	deps.setOrgPlan.mockResolvedValue(undefined);
});
afterEach(() => vi.resetAllMocks());

describe("liveProviderSubscription", () => {
	it("is null with no subscription, or a cancelled one whose id is still on the row", () => {
		expect(liveProviderSubscription(null)).toBeNull();
		expect(liveProviderSubscription(billing())).toBeNull();
		expect(liveProviderSubscription(billing({ paddleSubscriptionId: "sub_1", status: "canceled" }))).toBeNull();
	});

	it("names a live plan subscription at either provider, past_due included", () => {
		const live: BillingStatus[] = ["active", "trialing", "past_due"];
		for (const status of live) {
			expect(liveProviderSubscription(billing({ stripeSubscriptionId: "sub_s", status }))).toBe("plan");
			expect(liveProviderSubscription(billing({ paddleSubscriptionId: "sub_p", status }))).toBe("plan");
		}
	});

	it("names a live AI subscription", () => {
		expect(
			liveProviderSubscription(billing({ aiPaddleSubscriptionId: "sub_a", aiSubscriptionStatus: "active" })),
		).toBe("ai");
	});

	it("does not read an off-provider grant as a subscription", () => {
		expect(liveProviderSubscription(billing({ plan: "team", status: "active" }))).toBeNull();
	});
});

describe("setTestOrgFlag", () => {
	it("flags an organization and audits it", async () => {
		fake.flagged = false;
		await setTestOrgFlag(ORG, true, ACTOR);
		expect(auditTrail()).toEqual(["set_test_org:attempt", "set_test_org:result:ok"]);
		expect(testRowWrites()).toEqual([
			{ op: "insert", table: testOrganization, row: { organizationId: ORG, flaggedByEmail: ACTOR.email }, inTx: false },
		]);
	});

	it("refuses an organization with a live paid subscription, writing only the audit", async () => {
		deps.getOrgBilling.mockResolvedValue(billing({ paddleSubscriptionId: "sub_p", status: "active" }));
		await expect(setTestOrgFlag(ORG, true, ACTOR)).rejects.toBeInstanceOf(TestOrgRefusal);
		expect(auditTrail()).toEqual(["set_test_org:attempt", "set_test_org:result:error"]);
		expect(testRowWrites()).toEqual([]);
	});

	it("clearing puts the organization back on Hobby with AI Free, in the same transaction as the delete", async () => {
		await setTestOrgFlag(ORG, false, ACTOR);
		expect(fake.tx).not.toBeNull();
		expect(deps.setOrgPlan).toHaveBeenCalledWith(
			{
				orgId: ORG,
				plan: "community",
				status: "none",
				seats: null,
				periodEnd: null,
				ai: { tier: "ai_free", status: "none" },
			},
			fake.tx,
		);
		expect(deps.getOrgBilling).toHaveBeenCalledWith(ORG, fake.tx);
		// The row goes on the same transaction, which also drops the phantom counts (fresh).
		expect(testRowWrites()).toEqual([{ op: "delete", table: testOrganization, inTx: true }]);
		expect(auditTrail()).toEqual(["clear_test_org:attempt", "clear_test_org:result:ok"]);
	});

	it("keeps the flag when the reset to Hobby fails", async () => {
		deps.setOrgPlan.mockRejectedValue(new Error("boom"));
		await expect(setTestOrgFlag(ORG, false, ACTOR)).rejects.toThrow("boom");
		expect(testRowWrites()).toEqual([]);
		expect(auditTrail()).toEqual(["clear_test_org:attempt", "clear_test_org:result:error"]);
	});

	it("leaves a since-subscribed organization's plan to its provider, clearing only the flag", async () => {
		deps.getOrgBilling.mockResolvedValue(billing({ plan: "team", status: "active", paddleSubscriptionId: "sub_p" }));
		await setTestOrgFlag(ORG, false, ACTOR);
		expect(deps.setOrgPlan).not.toHaveBeenCalled();
		expect(testRowWrites()).toEqual([{ op: "delete", table: testOrganization, inTx: true }]);
	});

	it("refuses an organization that does not exist", async () => {
		fake.orgExists = false;
		await expect(setTestOrgFlag(ORG, true, ACTOR)).rejects.toThrow(/not found/);
		expect(testRowWrites()).toEqual([]);
	});

	it("writes nothing at all without a reason", async () => {
		await expect(setTestOrgFlag(ORG, true, { ...ACTOR, reason: "  " })).rejects.toThrow(/reason/);
		expect(fake.writes).toEqual([]);
	});
});

describe("switchTestOrg", () => {
	it("refuses an organization that is not flagged, before any plan write", async () => {
		fake.flagged = false;
		await expect(
			switchTestOrg(ORG, { plan: "team", aiTier: "ai_plus", usage: "near" }, ACTOR),
		).rejects.toBeInstanceOf(TestOrgRefusal);
		expect(deps.setOrgPlan).not.toHaveBeenCalled();
		expect(auditTrail()).toEqual(["switch_test_org:attempt", "switch_test_org:result:error"]);
	});

	it("refuses a flagged organization that has since subscribed", async () => {
		deps.getOrgBilling.mockResolvedValue(billing({ stripeSubscriptionId: "sub_s", status: "trialing" }));
		await expect(
			switchTestOrg(ORG, { plan: "enterprise", aiTier: "ai_max", usage: "fresh" }, ACTOR),
		).rejects.toBeInstanceOf(TestOrgRefusal);
		expect(deps.setOrgPlan).not.toHaveBeenCalled();
		expect(testRowWrites()).toEqual([]);
	});

	it("writes Pro through setOrgPlan as an open-ended grant, then the preset's phantoms", async () => {
		const result = await switchTestOrg(ORG, { plan: "team", aiTier: "ai_plus", usage: "near" }, ACTOR);
		expect(deps.setOrgPlan).toHaveBeenCalledWith({
			orgId: ORG,
			plan: "team",
			status: "active",
			seats: 4,
			periodEnd: null,
			ai: { tier: "ai_plus", status: "active" },
		});
		const [update] = testRowWrites();
		expect(update).toMatchObject({
			op: "update",
			row: {
				usagePreset: "near",
				phantomRunnerMinutes: result.phantom.runnerMinutes,
				phantomInflightJobs: result.phantom.inflightJobs,
				phantomAiWeeklyCredits: result.phantom.aiWeeklyCredits,
			},
		});
		expect(result.phantom.runnerMinutes).toBe(450);
		expect(auditTrail()).toEqual(["switch_test_org:attempt", "switch_test_org:result:ok"]);
		expect(deps.emitUsageHint).toHaveBeenCalledWith(ORG);
	});

	it("writes Hobby as community with status none, and AI Free with status none", async () => {
		await switchTestOrg(ORG, { plan: "community", aiTier: "ai_free", usage: "fresh" }, ACTOR);
		expect(deps.setOrgPlan).toHaveBeenCalledWith(
			expect.objectContaining({
				plan: "community",
				status: "none",
				seats: null,
				ai: { tier: "ai_free", status: "none" },
			}),
		);
	});

	it("records a failed plan write as an error and writes no phantoms", async () => {
		deps.setOrgPlan.mockRejectedValue(new Error("boom"));
		await expect(
			switchTestOrg(ORG, { plan: "team", aiTier: "ai_free", usage: "over" }, ACTOR),
		).rejects.toThrow("boom");
		expect(auditTrail()).toEqual(["switch_test_org:attempt", "switch_test_org:result:error"]);
		expect(testRowWrites()).toEqual([]);
	});
});

describe("testOrgState", () => {
	it("is null for an organization that is not flagged", async () => {
		fake.flagged = false;
		expect(await testOrgState(ORG)).toBeNull();
	});

	it("reads the effective plan: an inactive row is Hobby", async () => {
		deps.getOrgBilling.mockResolvedValue(billing({ plan: "team", status: "canceled" }));
		expect(await testOrgState(ORG)).toEqual({ plan: "community", aiTier: "ai_free", usage: "near" });
		deps.getOrgBilling.mockResolvedValue(billing({ plan: "team", status: "active" }));
		expect((await testOrgState(ORG))?.plan).toBe("team");
	});
});
