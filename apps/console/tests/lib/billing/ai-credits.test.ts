// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { AI_CATALOG_VERSIONS } from "@repo/plan-catalog";
import { describe, expect, it } from "vitest";
import {
	AI_CREDIT_PACKS,
	CREDIT_UNIT_MICROS,
	costToCredits,
	creditPack,
	creditsFor,
	SCAN_CREDITS,
} from "@/lib/billing/ai-credits";

describe("costToCredits", () => {
	it("converts real cost (USD micros) to cost-weighted credits, rounding up", () => {
		// 1 credit = $0.001 = 1000 micros.
		expect(CREDIT_UNIT_MICROS).toBe(1000);
		// A ~$0.084 Sonnet turn ≈ 84 credits; a ~$0.117 Opus turn ≈ 117.
		expect(costToCredits(84_000)).toBe(84);
		expect(costToCredits(117_000)).toBe(117);
		// A zero-cost row is zero credits.
		expect(costToCredits(0)).toBe(0);
	});

	it("rounds a fractional-unit cost up (never undercharges)", () => {
		expect(costToCredits(1)).toBe(1); // $0.000001 → 1 credit
		expect(costToCredits(1500)).toBe(2); // 1.5 units → 2 credits
	});
});

describe("creditsFor", () => {
	it("charges the fixed nominal cost for a scan and nothing for metered turns", () => {
		// Scan is the only fixed-cost kind.
		expect(creditsFor("scan")).toBe(SCAN_CREDITS);
		expect(SCAN_CREDITS).toBe(30);
		// Metered turns settle their real cost — no fixed per-message charge.
		expect(creditsFor("agent")).toBe(0);
		expect(creditsFor("support")).toBe(0);
	});
});

// Ranges over every PUBLISHED version of every AI line in the catalog (not only the version on sale: an
// organization can be held to an older one), and over all four caps the guard checks a scan against.
// It does not range over an admin's own spend limit, which may be set below one scan on purpose.
describe("a scan fits every AI tier", () => {
	const versions = Object.values(AI_CATALOG_VERSIONS).flat();

	it("reads the tiers from the catalog", () => {
		expect(new Set(versions.map((v) => v.line))).toEqual(new Set(Object.keys(AI_CATALOG_VERSIONS)));
		expect(versions.map((v) => v.line)).toContain("ai_free");
	});

	it.each(versions)("$line v$version", ({ limits }) => {
		expect(SCAN_CREDITS).toBeLessThanOrEqual(limits["ai.sessionCredits"]);
		expect(SCAN_CREDITS).toBeLessThanOrEqual(limits["ai.perUserSessionCredits"]);
		expect(SCAN_CREDITS).toBeLessThanOrEqual(limits["ai.weeklyCredits"]);
		expect(SCAN_CREDITS).toBeLessThanOrEqual(limits["ai.perUserWeeklyCredits"]);
	});

	it("gives a new free organization 4 scans in a session and 17 in a week", () => {
		const free = AI_CATALOG_VERSIONS.ai_free.at(-1)?.limits;
		expect(Math.floor((free?.["ai.sessionCredits"] ?? 0) / SCAN_CREDITS)).toBe(4);
		expect(Math.floor((free?.["ai.weeklyCredits"] ?? 0) / SCAN_CREDITS)).toBe(17);
	});
});

describe("creditPack", () => {
	it("looks up a known pack", () => {
		expect(creditPack("s")).toEqual({ id: "s", credits: 5_000, amount: { usd: 1_900, eur: 1_700 } });
	});

	it("returns undefined for an unknown id", () => {
		expect(creditPack("nope")).toBeUndefined();
	});
});

describe("AI_CREDIT_PACKS invariants", () => {
	it("has unique ids and strictly positive credits/amounts", () => {
		const ids = AI_CREDIT_PACKS.map((p) => p.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const p of AI_CREDIT_PACKS) {
			expect(p.credits).toBeGreaterThan(0);
			expect(p.amount.usd).toBeGreaterThan(0);
			expect(p.amount.eur).toBeGreaterThan(0);
		}
	});

	it("prices every pack comfortably above the $0.001 cost-of-serve", () => {
		// $/credit must exceed the cost-of-serve unit ($0.001) so packs carry margin.
		for (const p of AI_CREDIT_PACKS) {
			const usdPerCredit = p.amount.usd / 100 / p.credits;
			expect(usdPerCredit).toBeGreaterThan(0.001);
		}
	});

	it("offers larger packs at a better per-credit price", () => {
		const sorted = [...AI_CREDIT_PACKS].sort((a, b) => a.credits - b.credits);
		for (const currency of ["usd", "eur"] as const) {
			const rate = (p: (typeof AI_CREDIT_PACKS)[number]) => p.amount[currency] / p.credits;
			for (let i = 1; i < sorted.length; i++) {
				expect(rate(sorted[i])).toBeLessThanOrEqual(rate(sorted[i - 1]));
			}
		}
	});
});
