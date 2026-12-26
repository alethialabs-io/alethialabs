// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A rule's volume (lib/alerts/rule-stats.ts): folding per-day groups into 7-day counts, today and a
// 14-day series, and the noisy-rule threshold (4x the 14-day hourly average, at least 20 messages).
// The SQL itself runs against real Postgres in tests/integration/alerts-lifecycle.test.ts.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/builtin", () => ({ PROBLEMS_RULE_KEY: "builtin:problems-with-alerting", raiseBuiltinProblem: vi.fn() }));
vi.mock("@/lib/alerts/lifecycle", () => ({ resolveAlert: vi.fn() }));

import { foldRuleStats, isNoisy, NOISY_FLOOR, RULE_SERIES_DAYS, ruleSubject } from "@/lib/alerts/rule-stats";

describe("foldRuleStats", () => {
	const seriesStart = new Date("2026-12-13T00:00:00Z"); // today is 2026-12-26

	it("sums the week, keeps today, and places each day in the series", () => {
		const stats = foldRuleStats(
			[
				{ rule_id: "r1", day: "2026-12-13", sent: 5, sent_7d: 0, fired_7d: 0 },
				{ rule_id: "r1", day: "2026-12-25", sent: 4, sent_7d: 4, fired_7d: 2 },
				{ rule_id: "r1", day: "2026-12-26", sent: 3, sent_7d: 3, fired_7d: 1 },
				{ rule_id: null, day: "2026-12-26", sent: 9, sent_7d: 9, fired_7d: 9 },
			],
			seriesStart,
		);
		expect([...stats.keys()]).toEqual(["r1"]);
		const r1 = stats.get("r1");
		expect(r1).toMatchObject({ fired7d: 3, sent7d: 7, today: 3 });
		expect(r1?.daily).toHaveLength(RULE_SERIES_DAYS);
		expect(r1?.daily[0]).toBe(5);
		expect(r1?.daily[RULE_SERIES_DAYS - 2]).toBe(4);
		expect(r1?.daily[RULE_SERIES_DAYS - 1]).toBe(3);
	});
});

describe("isNoisy", () => {
	it("needs at least the floor of messages in the hour", () => {
		expect(isNoisy(NOISY_FLOOR - 1, 0)).toBe(false);
		expect(isNoisy(NOISY_FLOOR, 0)).toBe(true);
	});

	it("needs more than 4x the 14-day hourly average", () => {
		const hours = RULE_SERIES_DAYS * 24;
		// An average of 10 an hour: 40 is not more than 4x, 41 is.
		expect(isNoisy(40, 10 * hours)).toBe(false);
		expect(isNoisy(41, 10 * hours)).toBe(true);
	});

	it("a rule's condition is keyed by the rule", () => {
		expect(ruleSubject("r1")).toBe("rule:r1");
	});
});
