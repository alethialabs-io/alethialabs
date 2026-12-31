// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// The guest-pass section's rows (components/gifts/billing/guest-passes-model.ts) and the plan card's
// gift state (gift-plan.tsx `giftPlanState`). Since billing Δ10 the rows are only the passes given;
// the passes left are one line of text.

import { describe, expect, it } from "vitest";
import { giftPlanState } from "@/components/gifts/billing/gift-plan";
import {
	givenPassRows,
	linkWorksUntil,
	nextMonthStart,
	PASSES,
	passesLeftLine,
	refusalSentence,
} from "@/components/gifts/billing/guest-passes-model";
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
	return { eligible: true, plan: "pro", month: MONTH, allowance: 3, issued, remaining: 3 - issued, ...over };
}

describe("givenPassRows (billing Δ10: only the passes given)", () => {
	it("is the month's given passes, oldest first, each with one detail", () => {
		const rows = givenPassRows(allowance(2), [
			pass("b", { state: "redeemed", createdAt: "2026-11-26T00:00:00.000Z", redeemedAt: "2026-11-26T00:00:00.000Z" }),
			pass("a"),
		]);
		expect(rows.map((r) => r.kind)).toEqual(["sent", "redeemed"]);
		expect(rows[0]).toMatchObject({ given: "24 Nov 2026", detail: "The link works until 24 Dec 2026" });
		// Redeemed: Pro for the pass's 14 days from the day it was redeemed.
		expect(rows[1]).toMatchObject({ given: "26 Nov 2026", detail: "Pro until 10 Dec 2026" });
	});

	it("leaves out cancelled passes and last month's, and draws no rows for passes still to give", () => {
		expect(givenPassRows(allowance(0), [pass("x", { state: "revoked" }), pass("y", { allowanceMonth: "2026-10" })])).toEqual([]);
	});

	it("says when an expired link expired", () => {
		const [row] = givenPassRows(allowance(1), [pass("e", { state: "expired" })]);
		expect(row).toMatchObject({ kind: "expired", detail: "The link expired on 24 Dec 2026" });
	});
});

describe("passesLeftLine", () => {
	it("says how many are left, of how many, and when new ones come", () => {
		expect(passesLeftLine(allowance(2), false)).toBe(
			"1 of 3 passes left this month. New passes on 1 Dec 2026. Each gives someone new 14 days of Pro.",
		);
		expect(passesLeftLine(allowance(0, { plan: "enterprise", allowance: 10, remaining: 10 }), false)).toMatch(/^10 of 10 passes left/);
	});

	it("says the passes are paused while a payment is due", () => {
		expect(passesLeftLine(allowance(1, { eligible: false, allowance: 0, remaining: 0 }), true)).toBe(PASSES.paused);
	});
});

describe("linkWorksUntil", () => {
	it("is 30 days on, the server's link lifetime", () => {
		expect(linkWorksUntil(new Date("2028-04-03T12:00:00.000Z"))).toBe("3 May 2028");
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

	it("names the row menu's item so it cannot be read as the plan's Cancel plan (#8076)", () => {
		expect(PASSES.cancel).toBe("Cancel pass");
		expect(PASSES.rowMenu("24 Nov 2026")).toBe("Actions for the pass given 24 Nov 2026");
	});
});

describe("giftPlanState", () => {
	const NOW = new Date("2026-12-01T00:00:00.000Z");
	/** A credit, overridden by `over`. */
	function credit(over: Partial<OrgCreditView>): OrgCreditView {
		return {
			id: "c",
			source: "gift",
			plan: "pro",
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
