// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The Pro handover at a contract's start (#8227, ruling of 2026-11-30). What must hold:
//   · on a paid-Pro org, the provider is asked to end THAT subscription now; once it accepts, Enterprise
//     is written, the activation is active, the handover is settled with its credit, and the act is in
//     enterprise_event and in platform_audit;
//   · a provider that refuses does not undo the activation: nothing is written to the billing row, the
//     handover records the attempt and the error, a `pro_handover_failed` event is written, and the
//     activation is the staff queue's "Pro still active" item.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, inserted } from "./fake-db";

const h = vi.hoisted(() => {
	const state: { db: unknown; upsertOrgBilling: ReturnType<typeof vi.fn> } = { db: null, upsertOrgBilling: vi.fn(async () => undefined) };
	return state;
});

vi.mock("@/lib/db", () => ({ getServiceDb: () => h.db }));
vi.mock("@/lib/billing/queries", () => ({ upsertOrgBilling: h.upsertOrgBilling }));
vi.mock("@/lib/billing/stripe", () => ({ getStripe: vi.fn() }));
vi.mock("@/lib/billing/paddle/api", () => ({ paddleClient: vi.fn() }));

import { enterpriseActivation, enterpriseEvent, organizationBilling, paddleTransaction, platformAudit } from "@/lib/db/schema";
import { settleProHandover } from "@/lib/enterprise-plan/pro-handover";

const ACT = "33333333-3333-4333-8333-333333333333";
const ORG = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2026-12-01T00:00:00.000Z");

/** A contract whose start has come, on an org paying Paddle Pro, with its handover due. */
function seed() {
	const fake = createFakeDb();
	h.db = fake.handle();
	fake.rows.set(enterpriseActivation, [
		{
			id: ACT,
			kind: "contract",
			state: "scheduled",
			organizationId: ORG,
			seats: 25,
			termStart: new Date("2026-12-01T00:00:00.000Z"),
			termEnd: new Date("2027-12-01T00:00:00.000Z"),
			contactEmail: "jordan@halden.eu",
			contactName: "Jordan",
			salesOwnerEmail: "dana@alethialabs.io",
			orderFormReference: "AL 2026/0142",
			proHandover: { provider: "paddle", subscriptionId: "sub_pro", state: "due", credit: null },
		},
	]);
	fake.rows.set(organizationBilling, [
		{
			plan: "team",
			status: "active",
			seats: 4,
			currentPeriodEnd: new Date("2026-12-16T00:00:00.000Z"),
			stripeCustomerId: null,
			stripeSubscriptionId: null,
			paddleSubscriptionId: "sub_pro",
		},
	]);
	// The paid November 16 – December 16 period: 3000 minor units for 30 days.
	fake.rows.set(paddleTransaction, [
		{
			start: new Date("2026-11-16T00:00:00.000Z"),
			end: new Date("2026-12-16T00:00:00.000Z"),
			subtotalMinor: 3000,
			currency: "EUR",
			refundedAt: null,
		},
	]);
	return fake;
}

beforeEach(() => vi.clearAllMocks());

describe("a contract starting on a paid-Pro org", () => {
	it("ends Pro at the provider, starts Enterprise and settles the credit", async () => {
		const fake = seed();
		const end = vi.fn(async () => undefined);
		const result = await settleProHandover(ACT, "jordan@halden.eu", NOW, end);

		expect(end).toHaveBeenCalledWith({ provider: "paddle", subscriptionId: "sub_pro" });
		expect(result).toMatchObject({ outcome: "ended", start: { started: true } });
		expect(h.upsertOrgBilling).toHaveBeenCalledWith(
			expect.objectContaining({ organizationId: ORG, plan: "enterprise", status: "active", seats: 25 }),
			expect.anything(),
		);
		const [activation] = fake.rows.get(enterpriseActivation) ?? [];
		expect(activation).toMatchObject({
			state: "active",
			proHandover: {
				state: "settled",
				attempts: 1,
				providerEndedAt: NOW.toISOString(),
				// 15 of the 30 paid days unused: half the subtotal.
				credit: { days: 15, amountMinor: 1500, currency: "EUR" },
			},
		});
		const kinds = inserted(fake, enterpriseEvent).map((e) => e.kind);
		expect(kinds).toEqual(expect.arrayContaining(["pro_handover_ended", "activation_started", "activation_welcome_notice"]));
		expect(inserted(fake, platformAudit).map((r) => [r.action, r.phase])).toEqual(
			expect.arrayContaining([
				["enterprise_pro_handover_end", "attempt"],
				["enterprise_pro_handover_end", "result"],
				["enterprise_contract_start", "result"],
			]),
		);
	});
});

describe("a provider that refuses", () => {
	it("keeps the activation, records the attempt and queues a Pro-still-active item", async () => {
		const fake = seed();
		const end = vi.fn(async () => {
			throw new Error("Paddle answered 500");
		});
		const result = await settleProHandover(ACT, "system:enterprise-sweep", NOW, end);

		expect(result).toEqual({ outcome: "failed", error: "Error: Paddle answered 500" });
		expect(h.upsertOrgBilling).not.toHaveBeenCalled();
		const [activation] = fake.rows.get(enterpriseActivation) ?? [];
		expect(activation).toMatchObject({
			state: "scheduled",
			proHandover: { state: "due", attempts: 1, lastError: "Error: Paddle answered 500", lastAttemptAt: NOW.toISOString() },
		});
		// Due, and not ended at the provider: what `proStillActive` and the staff queue's filter read.
		expect(activation?.proHandover).not.toHaveProperty("providerEndedAt");
		expect(inserted(fake, enterpriseEvent).map((e) => e.kind)).toEqual(["pro_handover_failed"]);
		expect(inserted(fake, platformAudit)).toEqual([]);
	});
});
