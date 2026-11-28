// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// #8095: the gift and guest-pass rows of Plan history (gift-design SPEC §2.4), derived from the
// org's plan credits and its billing row: applied, queued, credit, kept and ended.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));

import { type CreditFact, giftHistoryEntries, giftHoldsPlan } from "@/lib/gifts/plan-history";

const DAY = 86_400_000;
const NOW = new Date("2026-11-28T12:00:00.000Z");

/** A credit redeemed `ago` days before NOW, starting `startIn` days after that, for `termDays`. */
function credit(over: Partial<CreditFact> & { ago?: number; startIn?: number } = {}): CreditFact {
	const { ago = 0, startIn = 0, ...rest } = over;
	const createdAt = new Date(NOW.getTime() - ago * DAY);
	const termDays = rest.termDays ?? 90;
	const startsAt = new Date(createdAt.getTime() + startIn * DAY);
	return {
		source: "gift",
		mode: "granted",
		termDays,
		createdAt,
		startsAt,
		endsAt: new Date(startsAt.getTime() + termDays * DAY),
		...rest,
	};
}

const UNPAID = { subscribed: false, welcomedAt: null };

describe("giftHistoryEntries", () => {
	it("a gift applied now: Gift applied — Pro for 3 months", () => {
		const [row] = giftHistoryEntries([credit()], UNPAID, NOW);
		expect(row).toEqual({
			when: NOW.toISOString(),
			title: "Gift applied — Pro for 3 months",
			detail: "From Alethia Labs, until 26 Feb 2027.",
		});
	});

	it("a gift behind a running one: Gift queued — starts {date}", () => {
		const [row] = giftHistoryEntries([credit({ mode: "extended", startIn: 48 })], UNPAID, NOW);
		expect(row?.title).toBe("Gift queued — starts 15 Jan 2027");
		expect(row?.detail).toBe("Pro for 3 months, until 15 Apr 2027.");
	});

	it("a gift on a paid org: Gift applied — 3 months of credit, with the renewal it moved", () => {
		const deferred = credit({
			mode: "renewal_deferred",
			startsAt: new Date("2026-12-12T00:00:00.000Z"),
			endsAt: new Date("2027-03-12T00:00:00.000Z"),
		});
		const [row, ...rest] = giftHistoryEntries([deferred], { subscribed: true, welcomedAt: new Date("2026-06-12") }, NOW);
		expect(row?.title).toBe("Gift applied — 3 months of credit");
		expect(row?.detail).toBe("Renewal moved from 12 Dec 2026 to 12 Mar 2027.");
		// A deferral never held the plan, so there is no kept or ended row for it.
		expect(rest).toEqual([]);
	});

	it("a guest pass reads in days", () => {
		const [row] = giftHistoryEntries([credit({ source: "guest_pass", termDays: 14 })], UNPAID, NOW);
		expect(row?.title).toBe("Guest pass applied — Pro for 14 days");
		expect(row?.detail).toBe("Until 12 Dec 2026.");
	});

	it("the last gift ended with nothing after it: Gift ended — moved to Hobby, at its end", () => {
		const ended = credit({ ago: 100 });
		const rows = giftHistoryEntries([ended], UNPAID, NOW);
		expect(rows[1]).toEqual({
			when: ended.endsAt.toISOString(),
			title: "Gift ended — moved to Hobby",
			detail: "Nothing was deleted and nobody was removed.",
		});
	});

	it("a subscription bought while the gift ran: Kept Pro — payment added, and no ended row", () => {
		const gift = credit({ ago: 100 });
		const welcomedAt = new Date(gift.endsAt.getTime() - 7 * DAY);
		const rows = giftHistoryEntries([gift], { subscribed: true, welcomedAt }, NOW);
		expect(rows).toHaveLength(2);
		expect(rows[1]).toEqual({
			when: welcomedAt.toISOString(),
			title: "Kept Pro — payment added",
			detail: "Billed from 18 Nov 2026, when the gifted time ends.",
		});
	});

	it("a subscription that predates the gift is not Keep Pro", () => {
		const rows = giftHistoryEntries([credit()], { subscribed: true, welcomedAt: new Date("2026-01-01") }, NOW);
		expect(rows.map((r) => r.title)).toEqual(["Gift applied — Pro for 3 months"]);
	});
});

describe("giftHoldsPlan", () => {
	it("is true while an own-layer credit has not ended and no subscription backs the row", () => {
		expect(giftHoldsPlan([credit()], UNPAID, NOW)).toBe(true);
		expect(giftHoldsPlan([credit()], { subscribed: true, welcomedAt: null }, NOW)).toBe(false);
		expect(giftHoldsPlan([credit({ ago: 100 })], UNPAID, NOW)).toBe(false);
		expect(giftHoldsPlan([credit({ mode: "renewal_deferred" })], UNPAID, NOW)).toBe(false);
	});
});
