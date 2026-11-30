// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The plan standing beside an Enterprise pilot on a paid-Pro org (#8227): while the pilot runs the
// standing is Enterprise, in force; once it has ended the same, unwritten Pro row answers Pro again.
// A row with no provider subscription never asks about a pilot.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb } from "../enterprise-plan/fake-db";

const h = vi.hoisted(() => {
	const state: { db: unknown } = { db: null };
	return state;
});

vi.mock("@/lib/db", () => ({ getServiceDb: () => h.db }));
vi.mock("@/lib/enterprise-plan/overlay", () => ({ pilotOverlayRunning: vi.fn(async () => false) }));

import { getOrgPlanStanding } from "@/lib/billing/queries";
import { organizationBilling } from "@/lib/db/schema";
import { pilotOverlayRunning } from "@/lib/enterprise-plan/overlay";

const NOW = new Date("2026-12-01T00:00:00.000Z");

/** A billing row, overridden by `over`. */
function seed(over: Record<string, unknown>) {
	const fake = createFakeDb();
	h.db = fake.handle();
	fake.rows.set(organizationBilling, [
		{
			plan: "team",
			status: "active",
			currentPeriodEnd: new Date("2026-12-16T00:00:00.000Z"),
			stripeSubscriptionId: null,
			paddleSubscriptionId: "sub_pro",
			...over,
		},
	]);
}

beforeEach(() => vi.clearAllMocks());

describe("getOrgPlanStanding beside a pilot", () => {
	it("answers Enterprise while a pilot runs beside Pro, and Pro once it has ended", async () => {
		seed({});
		vi.mocked(pilotOverlayRunning).mockResolvedValueOnce(true);
		expect(await getOrgPlanStanding("org", NOW)).toEqual({ plan: "enterprise", inForce: true });
		expect(await getOrgPlanStanding("org", NOW)).toEqual({ plan: "team", inForce: true });
	});

	it("does not ask for a row with no provider subscription", async () => {
		seed({ plan: "community", status: "none", paddleSubscriptionId: null, currentPeriodEnd: null });
		expect(await getOrgPlanStanding("org", NOW)).toEqual({ plan: "community", inForce: false });
		expect(pilotOverlayRunning).not.toHaveBeenCalled();
	});
});
