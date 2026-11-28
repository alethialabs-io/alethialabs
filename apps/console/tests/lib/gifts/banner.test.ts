// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// When the shell's gift notice shows (lib/gifts/banner.ts `noticeFor`): a gift from 7 days out, a
// guest pass from 3, the strong banner within the last day, the ended banner for 14 days — and never
// when the org's own plan, not the gift, is what holds Pro.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));

import { type NoticeFacts, noticeFor } from "@/lib/gifts/banner";

const DAY = 86_400_000;
const NOW = new Date("2027-02-21T12:00:00.000Z");

/** Facts for a credit from `source` ending `days` from NOW that holds the plan. */
function facts(source: "gift" | "guest_pass", days: number, over: Partial<NonNullable<NoticeFacts["row"]>> = {}): NoticeFacts {
	const endsAt = new Date(NOW.getTime() + days * DAY);
	return {
		last: { source, endsAt },
		row: { plan: days > 0 ? "team" : "community", currentPeriodEnd: endsAt, subscribed: false, ...over },
	};
}

describe("noticeFor", () => {
	it("announces a gift from 7 days out and a pass from 3", () => {
		expect(noticeFor(facts("gift", 8), NOW)).toBeNull();
		expect(noticeFor(facts("gift", 7), NOW)).toMatchObject({ kind: "ending", source: "gift", strong: false });
		expect(noticeFor(facts("guest_pass", 4), NOW)).toBeNull();
		expect(noticeFor(facts("guest_pass", 3), NOW)).toMatchObject({ kind: "ending", source: "guest_pass", strong: false });
	});

	it("is strong within the last day", () => {
		expect(noticeFor(facts("gift", 0.5), NOW)).toMatchObject({ kind: "ending", strong: true });
	});

	it("shows the ended banner for 14 days", () => {
		expect(noticeFor(facts("gift", -1), NOW)).toMatchObject({ kind: "ended", source: "gift" });
		expect(noticeFor(facts("gift", -15), NOW)).toBeNull();
	});

	it("stays quiet when the org's own plan holds Pro", () => {
		expect(noticeFor(facts("gift", 2, { subscribed: true }), NOW)).toBeNull();
		expect(noticeFor(facts("gift", 2, { currentPeriodEnd: new Date(NOW.getTime() + 40 * DAY) }), NOW)).toBeNull();
		expect(noticeFor(facts("gift", -2, { plan: "team", currentPeriodEnd: new Date(NOW.getTime() + 20 * DAY) }), NOW)).toBeNull();
		expect(noticeFor({ last: null, row: null }, NOW)).toBeNull();
	});
});
