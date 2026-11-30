// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Where an org stands with Enterprise (#8255), and which notice that calls for. Pure: rows in, answer
// out. The rulings it encodes: a contract that ends gives 30 days of grace, then Hobby; a pilot ends
// with 7 days of grace and returns the org to the plan it had; contract reminders are the billing
// permission's, from 60 days out, strong in the last 7.

import { describe, expect, it } from "vitest";
import { enterpriseNoticeFor } from "@/lib/enterprise-plan/notice";
import { publicStanding, type StandingRow, standingOf } from "@/lib/enterprise-plan/standing";

const DAY = 86_400_000;
const NOW = new Date("2026-12-01T12:00:00.000Z");
const at = (days: number) => new Date(NOW.getTime() + days * DAY);

/** An activation row; a running contract unless `over` says otherwise. */
function row(over: Partial<StandingRow> = {}): StandingRow {
	return {
		kind: "contract",
		state: "active",
		termStart: at(-100),
		termEnd: at(265),
		seats: 40,
		pilotDays: null,
		salesOwnerEmail: "lead@alethialabs.io",
		contactName: "Priya Nair",
		contactEmail: "priya@example.com",
		orderFormReference: "OF-1",
		proHandover: null,
		previousPlan: null,
		endedAt: null,
		createdAt: at(-120),
		...over,
	};
}

const pilot = (over: Partial<StandingRow> = {}) =>
	row({
		kind: "pilot",
		termStart: at(-12),
		termEnd: at(18),
		pilotDays: 30,
		orderFormReference: null,
		previousPlan: { hadRow: true, plan: "team", status: "active", seats: 12, currentPeriodEnd: null },
		...over,
	});

const admin = { canManageBilling: true, readOnly: false };
const member = { canManageBilling: false, readOnly: false };

describe("standingOf", () => {
	it("is none with no activations, and none for a pilot that already ended", () => {
		expect(standingOf([], NOW)).toEqual({ kind: "none" });
		expect(standingOf([pilot({ state: "ended" })], NOW)).toEqual({ kind: "none" });
	});

	it("an active contract inside its term carries its facts and the Pro credit", () => {
		const s = standingOf(
			[
				row({
					proHandover: {
						provider: "paddle",
						subscriptionId: "sub_1",
						state: "settled",
						providerEndedAt: at(-100).toISOString(),
						credit: { days: 9, periodStart: null, periodEnd: null, amountMinor: 9600, currency: "USD" },
					},
				}),
			],
			NOW,
		);
		expect(s).toMatchObject({
			kind: "active",
			seats: 40,
			endsAt: at(265).toISOString(),
			contract: { orderFormReference: "OF-1", adminContact: { name: "Priya Nair", email: "priya@example.com" } },
			proCredit: { amountMinor: 9600, currency: "USD", days: 9, endedAt: at(-100).toISOString() },
		});
	});

	it("an active contract past its term is in its 30 days of grace, then Hobby", () => {
		const s = standingOf([row({ termStart: at(-380), termEnd: at(-15) })], NOW);
		expect(s).toMatchObject({ kind: "grace", day: 16, days: 30, hobbyAt: at(15).toISOString() });
	});

	it("a scheduled contract outranks the pilot it converts, an active one outranks both", () => {
		const scheduled = row({ state: "scheduled", termStart: at(5), termEnd: at(370) });
		expect(standingOf([pilot({ state: "converted" }), scheduled], NOW).kind).toBe("scheduled");
		expect(standingOf([scheduled, row(), pilot()], NOW).kind).toBe("active");
	});

	it("a running pilot says its day, its end, its grace end and the plan it returns to", () => {
		expect(standingOf([pilot()], NOW)).toMatchObject({
			kind: "pilot",
			phase: "running",
			day: 13,
			days: 30,
			endsAt: at(18).toISOString(),
			graceEndsAt: at(25).toISOString(),
			returnsTo: "team",
		});
	});

	it("a pilot past its end is in its 7-day grace; a pilot on Hobby returns to Hobby", () => {
		const s = standingOf([pilot({ termStart: at(-33), termEnd: at(-3), previousPlan: null })], NOW);
		expect(s).toMatchObject({ kind: "pilot", phase: "grace", returnsTo: "community" });
		// Past the grace the sweep ends it; until then nothing else claims the org.
		expect(standingOf([pilot({ termStart: at(-40), termEnd: at(-10) })], NOW)).toEqual({ kind: "none" });
	});

	it("an ended contract is the org's move to Hobby, dated when it happened", () => {
		const s = standingOf([row({ state: "ended", termEnd: at(-40), endedAt: at(-10) })], NOW);
		expect(s).toEqual({ kind: "ended", hobbyAt: at(-10).toISOString(), accountLead: "lead@alethialabs.io" });
	});

	it("publicStanding strips the order form, the admin contact and the credit", () => {
		const s = publicStanding(standingOf([row()], NOW));
		expect(s).toMatchObject({ kind: "active", contract: null, proCredit: null, seats: 40 });
	});
});

describe("enterpriseNoticeFor", () => {
	it("a pilot is calm with more than 7 days left, strong within them, for everyone", () => {
		expect(enterpriseNoticeFor(standingOf([pilot()], NOW), member, NOW)).toMatchObject({ kind: "pilot", strong: false, daysLeft: 18 });
		expect(enterpriseNoticeFor(standingOf([pilot({ termEnd: at(3) })], NOW), member, NOW)).toMatchObject({
			kind: "pilot",
			strong: true,
			daysLeft: 3,
		});
	});

	it("a pilot in its grace says when the features turn off", () => {
		const n = enterpriseNoticeFor(standingOf([pilot({ termStart: at(-33), termEnd: at(-3) })], NOW), member, NOW);
		expect(n).toMatchObject({ kind: "pilot_grace", featuresUntil: at(4).toISOString() });
	});

	it("contract reminders are the billing permission's, from 60 days, strong in the last 7", () => {
		const far = standingOf([row()], NOW);
		expect(enterpriseNoticeFor(far, admin, NOW)).toBeNull();
		const in30 = standingOf([row({ termEnd: at(30) })], NOW);
		expect(enterpriseNoticeFor(in30, admin, NOW)).toMatchObject({ kind: "contract_ending", strong: false, daysLeft: 30 });
		expect(enterpriseNoticeFor(in30, member, NOW)).toBeNull();
		expect(enterpriseNoticeFor(standingOf([row({ termEnd: at(7) })], NOW), admin, NOW)).toMatchObject({ strong: true });
	});

	it("the grace is everyone's; only the billing permission is offered Renew", () => {
		const grace = standingOf([row({ termEnd: at(-2) })], NOW);
		expect(enterpriseNoticeFor(grace, admin, NOW)).toMatchObject({ kind: "contract_grace", canRenew: true });
		expect(enterpriseNoticeFor(grace, member, NOW)).toMatchObject({ kind: "contract_grace", canRenew: false });
	});

	it("after the grace only a view-only member is told", () => {
		const ended = standingOf([row({ state: "ended", termEnd: at(-40), endedAt: at(-10) })], NOW);
		expect(enterpriseNoticeFor(ended, { canManageBilling: false, readOnly: true }, NOW)).toMatchObject({ kind: "read_only" });
		expect(enterpriseNoticeFor(ended, admin, NOW)).toBeNull();
	});
});
