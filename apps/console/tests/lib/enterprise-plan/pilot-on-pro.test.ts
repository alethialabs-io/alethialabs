// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// A pilot on a paid-Pro organization (#8227, ruling of 2026-11-30). What must hold: the pilot starts
// (no `org_pays_for_pro` refusal), the billing row the Pro subscription owns is NOT written, the plan
// the pilot returns to is that Pro, and when the pilot ends nothing is written back either — the row
// still holds Pro, so the org is on Pro again. The welcome and the platform log record the start.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, inserted } from "./fake-db";

const h = vi.hoisted(() => {
	const state: { db: unknown; upsertOrgBilling: ReturnType<typeof vi.fn> } = { db: null, upsertOrgBilling: vi.fn(async () => undefined) };
	return state;
});
const SECRET = "test-secret-at-least-32-characters-long";

vi.mock("@/lib/db", () => ({ getServiceDb: () => h.db }));
vi.mock("@/lib/billing/queries", () => ({ upsertOrgBilling: h.upsertOrgBilling }));
vi.mock("@/lib/config/auth", () => ({ getAuthConfig: () => ({ secret: "test-secret-at-least-32-characters-long", baseURL: "https://console.test" }) }));
vi.mock("@/lib/storage", () => ({ storage: { put: vi.fn(), get: vi.fn(), del: vi.fn() } }));
vi.mock("@/lib/billing/stripe", () => ({ getStripe: vi.fn() }));
vi.mock("@/lib/billing/paddle/api", () => ({ paddleClient: vi.fn() }));
vi.mock("@/lib/enterprise-plan/overlay", () => ({ pilotOverlayRunning: vi.fn(async () => false) }));
vi.mock("@/lib/enterprise-plan/notice-sender", () => ({ sendActivationWelcome: vi.fn(async () => "sent") }));

import { getServiceDb } from "@/lib/db";
import { enterpriseActivation, enterpriseEvent, member, organizationBilling, platformAudit } from "@/lib/db/schema";
import { startPilot } from "@/lib/enterprise-plan/activate";
import { activationLinkToken } from "@/lib/enterprise-plan/link";
import { sendActivationWelcome } from "@/lib/enterprise-plan/notice-sender";
import { restorePreviousPlan } from "@/lib/enterprise-plan/plan";

const ACT = "33333333-3333-4333-8333-333333333333";
const ORG = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2026-12-01T00:00:00.000Z");
const CONTACT = { userId: "55555555-5555-4555-8555-555555555555", email: "jordan@halden.eu", emailVerified: true };
const PRO = {
	plan: "team",
	status: "active",
	seats: 4,
	currentPeriodEnd: new Date("2026-12-16T00:00:00.000Z"),
	stripeCustomerId: null,
	stripeSubscriptionId: null,
	paddleSubscriptionId: "sub_pro",
};

/** A pilot staff sent for a Paddle Pro org, its owner the contact. */
function seed() {
	const fake = createFakeDb();
	h.db = fake.handle();
	fake.rows.set(enterpriseActivation, [
		{
			id: ACT,
			kind: "pilot",
			state: "sent",
			linkGeneration: 1,
			linkExpiresAt: new Date("2026-12-20T00:00:00.000Z"),
			organizationId: ORG,
			orgBoundBy: "staff",
			pilotDays: 30,
			seats: 10,
			termStart: null,
			termEnd: null,
			contactEmail: CONTACT.email,
			contactName: "Jordan",
			salesOwnerEmail: "dana@alethialabs.io",
			orderFormReference: null,
			proHandover: null,
		},
	]);
	fake.rows.set(member, [{ role: "owner", status: "active" }]);
	fake.rows.set(organizationBilling, [{ ...PRO }]);
	return fake;
}

beforeEach(() => vi.clearAllMocks());

describe("a pilot on a paid-Pro org", () => {
	it("starts beside Pro and never writes the billing row", async () => {
		const fake = seed();
		const result = await startPilot(activationLinkToken(ACT, 1, SECRET), CONTACT, NOW);

		expect(result).toEqual({
			ok: true,
			termStart: NOW.toISOString(),
			termEnd: "2026-12-31T00:00:00.000Z",
			planEndsAt: "2027-01-07T00:00:00.000Z",
		});
		expect(h.upsertOrgBilling).not.toHaveBeenCalled();
		expect(fake.writes.filter((w) => w.table === organizationBilling)).toEqual([]);
		const [activation] = fake.rows.get(enterpriseActivation) ?? [];
		expect(activation).toMatchObject({
			state: "active",
			previousPlan: { hadRow: true, plan: "team", status: "active", seats: 4 },
		});
		expect(inserted(fake, enterpriseEvent).map((e) => e.kind)).toEqual(
			expect.arrayContaining(["activation_welcome_notice", "activation_started"]),
		);
		expect(inserted(fake, platformAudit).map((r) => r.action)).toContain("enterprise_pilot_start");
		expect(sendActivationWelcome).toHaveBeenCalledWith(ACT);
	});

	it("returns to Pro when it ends: the row still holds Pro, so nothing is written back", async () => {
		const fake = seed();
		const written = await getServiceDb().transaction((tx) =>
			restorePreviousPlan(
				tx,
				ORG,
				{ hadRow: true, plan: "team", status: "active", seats: 4, currentPeriodEnd: PRO.currentPeriodEnd.toISOString() },
				new Date("2027-01-07T00:00:00.000Z"),
			),
		);
		expect(written).toBe(false);
		expect(h.upsertOrgBilling).not.toHaveBeenCalled();
		expect(fake.rows.get(organizationBilling)).toEqual([PRO]);
	});
});
