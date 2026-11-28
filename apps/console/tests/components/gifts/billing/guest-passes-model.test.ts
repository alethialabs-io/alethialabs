// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// The guest-pass section's rows (components/gifts/billing/guest-passes-model.ts) and the plan card's
// gift state (gift-plan.tsx `giftPlanState`): the list is the count, so its rows must be exactly the
// month's passes plus one per pass still to give.

import { describe, expect, it } from "vitest";
import { giftPlanState } from "@/components/gifts/billing/gift-plan";
import { nextMonthStart, PASSES, passRows, refusalSentence } from "@/components/gifts/billing/guest-passes-model";
import type { GuestPassAllowance, SenderPassView } from "@/lib/gifts/guest-passes";
import type { OrgCreditView } from "@/lib/gifts/read";

const MONTH = "2026-11";

/** A pass this month, overridden by `over`. */
function pass(id: string, over: Partial<SenderPassView> = {}): SenderPassView {
	return {
		id,
		state: "issued",
		allowanceMonth: MONTH,
		createdAt: "2026-11-24T10:00:00.000Z",
		expiresAt: "2026-12-24T10:00:00.000Z",
		redeemedAt: null,
		...over,
	};
}

/** A Pro allowance with `issued` passes given. */
function allowance(issued: number, over: Partial<GuestPassAllowance> = {}): GuestPassAllowance {
	return { eligible: true, plan: "team", month: MONTH, allowance: 3, issued, remaining: 3 - issued, ...over };
}

describe("passRows", () => {
	it("is the month's passes, then one row per pass still to give", () => {
		const rows = passRows(
			allowance(2),
			[pass("b", { state: "redeemed", createdAt: "2026-11-26T00:00:00.000Z", redeemedAt: "2026-11-26T00:00:00.000Z" }), pass("a")],
			false,
		);
		expect(rows.map((r) => r.kind)).toEqual(["sent", "redeemed", "unused"]);
		expect(rows.map((r) => r.n)).toEqual([1, 2, 3]);
		expect(rows[0]?.detail).toBe("sent 24 Nov 2026 · works until 24 Dec 2026");
	});

	it("leaves out cancelled passes and last month's", () => {
		const rows = passRows(allowance(0), [pass("x", { state: "revoked" }), pass("y", { allowanceMonth: "2026-10" })], false);
		expect(rows.map((r) => r.kind)).toEqual(["unused", "unused", "unused"]);
	});

	it("draws the plan's rows while a payment is due", () => {
		const rows = passRows(allowance(1, { eligible: false, allowance: 0, remaining: 0 }), [pass("a")], true);
		expect(rows).toHaveLength(3);
	});

	it("shows Enterprise's ten", () => {
		expect(passRows(allowance(0, { plan: "enterprise", allowance: 10, remaining: 10 }), [], false)).toHaveLength(10);
	});
});

describe("copy", () => {
	it("names the day new passes arrive", () => {
		expect(nextMonthStart("2026-11")).toBe("1 Dec 2026");
		expect(nextMonthStart("2026-12")).toBe("1 Jan 2027");
	});

	it("has a sentence for every refusal", () => {
		for (const r of ["not_paying", "allowance_used", "rate_limited", "send_failed", "invalid_input", "not_found", "already_redeemed", "already_revoked", "expired"] as const) {
			expect(refusalSentence(r).length).toBeGreaterThan(0);
		}
	});

	it("names the pass a row's Cancel cancels, starting with the word on the button (#8076)", () => {
		// The destructive-action audit finds this button as "Cancel pass <n>"; a bare "Cancel" also
		// matched the billing page's "Cancel plan". Starting with the visible word keeps label-in-name.
		expect(PASSES.cancelRowLabel(2)).toBe("Cancel pass 2");
		expect(PASSES.cancelRowLabel(2).startsWith(PASSES.cancel)).toBe(true);
		expect(PASSES.cancelRowLabel(2)).not.toMatch(/Cancel plan/i);
	});
});

describe("giftPlanState", () => {
	const NOW = new Date("2026-12-01T00:00:00.000Z");
	/** A credit, overridden by `over`. */
	function credit(over: Partial<OrgCreditView>): OrgCreditView {
		return {
			id: "c",
			source: "gift",
			plan: "team",
			applied: "granted",
			startsAt: "2026-11-28T00:00:00.000Z",
			endsAt: "2027-02-26T00:00:00.000Z",
			phase: "running",
			providerDeferral: "not_needed",
			superseded: false,
			...over,
		};
	}

	it("reads the gift holding the plan and a gift queued behind it", () => {
		const state = giftPlanState(
			[credit({}), credit({ id: "q", applied: "extended", phase: "upcoming", startsAt: "2027-02-26T00:00:00.000Z", endsAt: "2027-05-27T00:00:00.000Z" })],
			NOW,
		);
		expect(state.holding).toEqual({ source: "gift", endsAt: "2027-02-26T00:00:00.000Z", until: "2027-05-27T00:00:00.000Z" });
		expect(state.queuedUntil).toBe("2027-05-27T00:00:00.000Z");
	});

	it("reads nothing as holding the plan once a paid subscription superseded it (Keep Pro, #8019)", () => {
		const kept = giftPlanState([credit({ superseded: true })], NOW);
		expect(kept).toEqual({ holding: null, queuedUntil: null, creditMonths: null });
	});

	it("reads renewal credit on a paying org, and nothing once it ended", () => {
		const deferred = credit({ applied: "renewal_deferred", phase: "upcoming", startsAt: "2026-12-12T00:00:00.000Z", endsAt: "2027-03-12T00:00:00.000Z" });
		expect(giftPlanState([deferred], NOW)).toEqual({ holding: null, queuedUntil: null, creditMonths: 3 });
		expect(giftPlanState([credit({ phase: "ended" })], NOW)).toEqual({ holding: null, queuedUntil: null, creditMonths: null });
	});
});
