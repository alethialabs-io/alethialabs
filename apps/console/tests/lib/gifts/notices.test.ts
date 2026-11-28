// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// The pure half of the credit-notice sweep (lib/gifts/notices.ts): the windows, the payload a
// template will read, and the once-per-end key. The Postgres half needs a database and is not run here.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));

import type { PlanCredit } from "@/lib/db/schema/plan-gifts";
import { fallbackOf, firstLeadDays, noticeKey, noticePayload, noticeWindow } from "@/lib/gifts/notices";
import { allowanceMonth, isPayingRow, passExpiry } from "@/lib/gifts/guest-passes";
import { giftExpiryRefusal } from "@/lib/gifts/staff";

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
	it("tells a gift 7 days out and a pass 3 days out, both at 1 day, and keeps a week after the end", () => {
		expect(noticeWindow("ending_first", "gift", NOW)).toEqual({ after: new Date(NOW.getTime() + DAY), upTo: new Date(NOW.getTime() + 7 * DAY) });
		expect(noticeWindow("ending_first", "guest_pass", NOW)).toEqual({ after: new Date(NOW.getTime() + DAY), upTo: new Date(NOW.getTime() + 3 * DAY) });
		expect(noticeWindow("ending_1d", "gift", NOW)).toEqual({ after: NOW, upTo: new Date(NOW.getTime() + DAY) });
		expect(noticeWindow("ended", "guest_pass", NOW)).toEqual({ after: new Date(NOW.getTime() - 7 * DAY), upTo: NOW });
		expect(firstLeadDays("gift")).toBe(7);
		expect(firstLeadDays("guest_pass")).toBe(3);
	});
});

describe("noticePayload / noticeKey", () => {
	it("carries what a template needs, for owners and billing admins, and says where the org falls to", () => {
		expect(noticePayload("ending_first", credit())).toEqual({
			kind: "credit_ending",
			audience: "owners_and_billing_admins",
			leadDays: 3,
			creditId: "c-1",
			source: "guest_pass",
			plan: "team",
			applied: "granted",
			endsAt: new Date(NOW.getTime() + 7 * DAY).toISOString(),
			fallsTo: "hobby",
		});
		expect(noticePayload("ending_first", credit({ source: "gift" }))).toMatchObject({ leadDays: 7 });
		expect(noticePayload("ending_1d", credit({ source: "gift" }))).toMatchObject({ leadDays: 1 });
		expect(noticePayload("ended", credit({ mode: "renewal_deferred" }))).toMatchObject({ kind: "credit_ended", fallsTo: "own_plan" });
		expect(fallbackOf("extended")).toBe("hobby");
	});

	it("keys a notice on the credit AND its end, so a moved end is owed a fresh notice", () => {
		const a = noticeKey("ending_1d", credit());
		expect(noticeKey("ending_1d", credit())).toBe(a);
		expect(noticeKey("ending_first", credit())).not.toBe(a);
		expect(noticeKey("ending_1d", credit({ endsAt: new Date(NOW.getTime() + 9 * DAY) }))).not.toBe(a);
	});
});

describe("guest-pass allowance helpers", () => {
	it("names the UTC calendar month", () => {
		expect(allowanceMonth(new Date("2026-01-31T23:59:59.000Z"))).toBe("2026-01");
		expect(allowanceMonth(new Date("2026-12-01T00:00:00.000Z"))).toBe("2026-12");
	});

	it("a pass link expires at the end of the calendar month it was given", () => {
		expect(passExpiry(new Date("2026-12-10T12:00:00.000Z"))).toEqual(new Date("2027-01-01T00:00:00.000Z"));
		expect(passExpiry(new Date("2026-02-28T23:59:00.000Z"))).toEqual(new Date("2026-03-01T00:00:00.000Z"));
	});

	it("a staff-set gift expiry must be in the future and within a year", () => {
		expect(giftExpiryRefusal(undefined, NOW)).toBeNull();
		expect(giftExpiryRefusal(new Date(NOW.getTime() + 60 * DAY).toISOString(), NOW)).toBeNull();
		expect(giftExpiryRefusal(new Date(NOW.getTime() - DAY).toISOString(), NOW)).toBe("expiry_not_in_future");
		expect(giftExpiryRefusal(new Date(NOW.getTime() + 400 * DAY).toISOString(), NOW)).toBe("expiry_too_far");
	});

	it("counts a live provider subscription and an Enterprise contract as paying — never a trial, a gift or an Early Access grant", () => {
		const base: Parameters<typeof isPayingRow>[0] & object = {
			plan: "team",
			status: "active",
			billingProvider: "paddle",
			currentPeriodStart: NOW,
			currentPeriodEnd: new Date(NOW.getTime() + 20 * DAY),
			stripeSubscriptionId: null,
			paddleSubscriptionId: "sub_p",
		};
		expect(isPayingRow(base, NOW)).toBe(true);
		expect(isPayingRow({ ...base, status: "trialing" }, NOW)).toBe(false);
		const contract: typeof base = { ...base, plan: "enterprise", billingProvider: null, paddleSubscriptionId: null };
		expect(isPayingRow(contract, NOW)).toBe(true);
		const proContract: typeof base = { ...contract, plan: "team" };
		expect(isPayingRow(proContract, NOW)).toBe(false);
		expect(isPayingRow(null, NOW)).toBe(false);
	});
});
