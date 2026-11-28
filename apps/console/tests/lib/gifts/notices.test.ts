// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// The pure half of the credit-notice sweep (lib/gifts/notices.ts): the windows, the payload a
// template will read, and the once-per-end key. The Postgres half needs a database and is not run here.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));

import type { PlanCredit } from "@/lib/db/schema/plan-gifts";
import { fallbackOf, noticeKey, noticePayload, noticeWindow } from "@/lib/gifts/notices";
import { allowanceMonth, isPayingRow } from "@/lib/gifts/guest-passes";

const DAY = 86_400_000;
const NOW = new Date("2026-12-10T12:00:00.000Z");

/** A credit ending `endsInDays` from NOW. */
function credit(over: Partial<PlanCredit> = {}): PlanCredit {
	return {
		id: "c-1",
		organizationId: "org-1",
		source: "guest_pass",
		plan: "team",
		mode: "granted",
		termDays: 14,
		seats: null,
		startsAt: new Date(NOW.getTime() - 7 * DAY),
		endsAt: new Date(NOW.getTime() + 7 * DAY),
		providerDeferral: "not_needed",
		redeemedByUserId: null,
		createdAt: NOW,
		...over,
	};
}

describe("noticeWindow", () => {
	it("splits the last week at one day, and keeps a week after the end", () => {
		expect(noticeWindow("ending_7d", NOW)).toEqual({ after: new Date(NOW.getTime() + DAY), upTo: new Date(NOW.getTime() + 7 * DAY) });
		expect(noticeWindow("ending_1d", NOW)).toEqual({ after: NOW, upTo: new Date(NOW.getTime() + DAY) });
		expect(noticeWindow("ended", NOW)).toEqual({ after: new Date(NOW.getTime() - 7 * DAY), upTo: NOW });
	});
});

describe("noticePayload / noticeKey", () => {
	it("carries what a template needs, and says where the org falls to", () => {
		expect(noticePayload("ending_7d", credit())).toEqual({
			kind: "credit_ending",
			audience: "owners_and_billing_admins",
			leadDays: 7,
			creditId: "c-1",
			source: "guest_pass",
			plan: "team",
			applied: "granted",
			endsAt: new Date(NOW.getTime() + 7 * DAY).toISOString(),
			fallsTo: "hobby",
		});
		expect(noticePayload("ended", credit({ mode: "upgraded" }))).toMatchObject({ kind: "credit_ended", fallsTo: "own_plan" });
		expect(fallbackOf("extended")).toBe("hobby");
		expect(fallbackOf("queued")).toBe("hobby");
		expect(fallbackOf("renewal_deferred")).toBe("own_plan");
	});

	it("keys a notice on the credit AND its end, so a moved end is owed a fresh notice", () => {
		const a = noticeKey("ending_1d", credit());
		expect(noticeKey("ending_1d", credit())).toBe(a);
		expect(noticeKey("ending_7d", credit())).not.toBe(a);
		expect(noticeKey("ending_1d", credit({ endsAt: new Date(NOW.getTime() + 9 * DAY) }))).not.toBe(a);
	});
});

describe("guest-pass allowance helpers", () => {
	it("names the UTC calendar month", () => {
		expect(allowanceMonth(new Date("2026-01-31T23:59:59.000Z"))).toBe("2026-01");
		expect(allowanceMonth(new Date("2026-12-01T00:00:00.000Z"))).toBe("2026-12");
	});

	it("counts a live provider subscription and an Enterprise contract as paying — never a trial or a gift", () => {
		const base: Parameters<typeof isPayingRow>[0] & object = {
			plan: "team",
			status: "active",
			billingProvider: "paddle",
			currentPeriodStart: NOW,
			currentPeriodEnd: new Date(NOW.getTime() + 20 * DAY),
			stripeSubscriptionId: null,
			paddleSubscriptionId: "sub_p",
		};
		expect(isPayingRow(base, false, NOW)).toBe(true);
		expect(isPayingRow({ ...base, status: "trialing" }, false, NOW)).toBe(false);
		const contract: typeof base = { ...base, plan: "enterprise", billingProvider: null, paddleSubscriptionId: null };
		expect(isPayingRow(contract, false, NOW)).toBe(true);
		expect(isPayingRow(contract, true, NOW)).toBe(false);
		const proContract: typeof base = { ...contract, plan: "team" };
		expect(isPayingRow(proContract, false, NOW)).toBe(false);
		expect(isPayingRow(null, false, NOW)).toBe(false);
	});
});
