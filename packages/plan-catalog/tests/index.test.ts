// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The plan catalog lives in @repo/plan-catalog (no test runner of its own); exercise it
// from the console suite, the same way @repo/ui/range is tested here.

import { describe, expect, it } from "vitest";
import {
	AI_PLAN_CATALOG,
	aiPlanMeta,
	aiPlanUnitAmountCents,
	asSupportedCurrency,
	checkoutFeaturesIn,
	formatSeatPrice,
	PAID_AI_PLANS,
	PAID_PLANS,
	PLAN_CATALOG,
	planIncludedCreditCents,
	planMeta,
	planUnitAmountCents,
	resolvePlanId,
	RUNNER_MINUTE_OVERAGE_PER_1000,
	runnerOverageAmountMinor,
} from "../src/index";

describe("planMeta", () => {
	it("resolves each known plan to its display entry", () => {
		expect(planMeta("community").name).toBe("Hobby");
		expect(planMeta("pro").name).toBe("Pro");
		expect(planMeta("enterprise").name).toBe("Enterprise");
	});

	it("reads the pre-#7989 id `team` as Pro for one release, and no entry carries it (#8323)", () => {
		expect(resolvePlanId("team")).toBe("pro");
		expect(resolvePlanId("pro")).toBe("pro");
		expect(resolvePlanId("community")).toBe("community");
		expect(planMeta("team")).toBe(planMeta("pro"));
		expect(planUnitAmountCents("team")).toBe(planUnitAmountCents("pro"));
		expect(PLAN_CATALOG.map((p) => p.id)).toEqual(["community", "pro", "enterprise"]);
	});

	it("falls back to community for an unknown id", () => {
		// @ts-expect-error — exercising the runtime fallback path
		expect(planMeta("mystery").id).toBe("community");
	});
});

describe("supported currency boundary", () => {
	it("accepts sale currencies and refuses unsupported Stripe quotes", () => {
		expect(asSupportedCurrency("usd")).toBe("usd");
		expect(asSupportedCurrency("eur")).toBe("eur");
		expect(asSupportedCurrency("jpy")).toBeNull();
		expect(formatSeatPrice(2000, "usd", "month")).toBe("$20 / seat / mo");
	});
});

describe("PLAN_CATALOG invariants", () => {
	it("has unique plan ids", () => {
		const ids = PLAN_CATALOG.map((p) => p.id);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it("marks Pro as per-seat with an included usage credit", () => {
		const team = planMeta("pro");
		expect(team.perSeat).toBe(true);
		expect(team.priceMonthly?.usd).toBeGreaterThan(0);
		expect(team.includedCredit?.usd).toBeGreaterThan(0);
	});

	it("prices Pro in both USD and EUR", () => {
		const team = planMeta("pro");
		expect(team.priceMonthly?.eur).toBeGreaterThan(0);
		// EUR is FX-adjusted, not parity.
		expect(team.priceMonthly?.eur).not.toBe(team.priceMonthly?.usd);
	});
});

describe("Hobby plan clouds", () => {
	it("names the four offered clouds and no hidden one", () => {
		// Written out, not rebuilt from @repo/cloud-catalog: the beta offers exactly these four
		// (alibaba-switch spec), and a test that recomputed the label would pass on any list.
		const platform = planMeta("community").included.find((group) => group.label === "Platform");
		expect(platform?.items).toContain("Multi-cloud provisioning (AWS, GCP, Azure and Hetzner)");
		expect(JSON.stringify(PLAN_CATALOG)).not.toMatch(/alibaba|digitalocean|civo/i);
	});
});

describe("checkoutFeaturesIn", () => {
	// The purchase sheet's "What's included" rail said "$20/mo" to a buyer whose order summary,
	// beside it, said "Included credit €18.00".
	it("states Pro's included credit in the buyer's currency", () => {
		const credit = (c: "usd" | "eur") =>
			checkoutFeaturesIn(planMeta("pro"), c).find((f) => f.title === "Flexible usage credit")?.detail;
		expect(credit("eur")).toBe("€18/mo toward metered runner-minutes");
		expect(credit("usd")).toBe("$20/mo toward metered runner-minutes");
	});

	it("leaves every other line as written", () => {
		const pro = planMeta("pro");
		const eur = checkoutFeaturesIn(pro, "eur");
		expect(eur.map((f) => f.title)).toEqual(pro.checkoutFeatures?.map((f) => f.title));
		const others = eur.filter((f) => f.creditSuffix === undefined);
		expect(others).toEqual(pro.checkoutFeatures?.filter((f) => f.creditSuffix === undefined));
	});

	it("keeps the written line when the plan has no credit in that currency", () => {
		const entry = { checkoutFeatures: [{ title: "Credit", detail: "as written", creditSuffix: "/mo" }], includedCredit: { usd: 500 } };
		expect(checkoutFeaturesIn(entry, "eur")[0]?.detail).toBe("as written");
		expect(checkoutFeaturesIn(entry, "usd")[0]?.detail).toBe("$5/mo");
	});
});

describe("planUnitAmountCents", () => {
	it("returns the per-currency amount in cents (default USD)", () => {
		// `priceMonthly` is MINOR units since #4176 part (b), so this is a LOOKUP and the
		// `* 100` both sides of it used to carry is gone.
		expect(planUnitAmountCents("pro")).toBe(planMeta("pro").priceMonthly?.usd);
		expect(planUnitAmountCents("pro", "usd")).toBe(planUnitAmountCents("pro"));
		expect(planUnitAmountCents("pro", "eur")).toBe(planMeta("pro").priceMonthly?.eur);
	});

	// THE UNIT IS THE THING THIS PINS, and an identity against the catalog cannot: if every
	// number in `priceMonthly` were divided by 100 tomorrow, the two assertions above would
	// still pass and Stripe would be told to charge 20 cents a seat. A literal is the only
	// assertion that fails on that, and it fails at the place the amount is SENT.
	it("hands Stripe minor units — $20 / seat is 2000, not 20", () => {
		expect(planUnitAmountCents("pro")).toBe(2000);
		expect(planUnitAmountCents("pro", "eur")).toBe(1800);
		expect(planIncludedCreditCents("pro")).toBe(2000);
		expect(planIncludedCreditCents("pro", "eur")).toBe(1800);
		expect(planIncludedCreditCents("community")).toBe(0);
	});

	it("throws for a plan without a numeric price (Enterprise)", () => {
		expect(() => planUnitAmountCents("enterprise")).toThrow();
		expect(() => planUnitAmountCents("enterprise", "eur")).toThrow();
	});

	it("treats community as the only free tier", () => {
		expect(planMeta("community").paid).toBe(false);
		expect(PLAN_CATALOG.filter((p) => !p.paid)).toHaveLength(1);
	});
});

describe("PAID_PLANS", () => {
	it("is exactly the paid tiers (excludes community)", () => {
		expect(PAID_PLANS.every((p) => p.paid)).toBe(true);
		expect(PAID_PLANS.map((p) => p.id)).not.toContain("community");
	});
});

describe("AI plan catalog (final pricing)", () => {
	it("prices AI Plus at $20 / mo (€18)", () => {
		const plus = aiPlanMeta("ai_plus");
		expect(plus.priceLabel).toBe("$20 / mo");
		expect(plus.priceMonthly?.usd).toBe(2000);
		expect(plus.priceMonthly?.eur).toBe(1800);
	});

	it("prices AI Max at $100 / mo (€90)", () => {
		const max = aiPlanMeta("ai_max");
		expect(max.priceLabel).toBe("$100 / mo");
		expect(max.priceMonthly?.usd).toBe(10000);
		expect(max.priceMonthly?.eur).toBe(9000);
	});

	it("keeps AI Free free", () => {
		const free = aiPlanMeta("ai_free");
		expect(free.paid).toBe(false);
		expect(free.priceMonthly?.usd).toBe(0);
	});

	it("never leaks model names into user-facing copy", () => {
		// Tiers are described by what Elench does, not by which model serves it.
		for (const entry of AI_PLAN_CATALOG) {
			const strings = [entry.name, entry.tagline, entry.advisor, ...entry.highlights];
			for (const s of strings) {
				expect(s).not.toMatch(/sonnet|opus|haiku|executor/i);
			}
		}
	});

	it("recommends exactly one paid tier (AI Plus) to the upgrade UI", () => {
		const recommended = AI_PLAN_CATALOG.filter((p) => p.recommended);
		expect(recommended.map((p) => p.id)).toEqual(["ai_plus"]);
	});

	it("PAID_AI_PLANS excludes the free tier (the upgrade chooser never shows it)", () => {
		expect(PAID_AI_PLANS.every((p) => p.paid)).toBe(true);
		expect(PAID_AI_PLANS.map((p) => p.id)).toEqual(["ai_plus", "ai_max"]);
	});
});

describe("aiPlanUnitAmountCents (Stripe-provisioning SSOT)", () => {
	it("returns the final per-currency AI amounts in cents", () => {
		expect(aiPlanUnitAmountCents("ai_plus")).toBe(2000);
		expect(aiPlanUnitAmountCents("ai_plus", "eur")).toBe(1800);
		expect(aiPlanUnitAmountCents("ai_max")).toBe(10000);
		expect(aiPlanUnitAmountCents("ai_max", "eur")).toBe(9000);
	});

	it("is free (0 cents) for AI Free rather than throwing", () => {
		expect(aiPlanUnitAmountCents("ai_free")).toBe(0);
	});
});

describe("runnerOverageAmountMinor (overage SSOT)", () => {
	it("prices $0.012 / €0.011 per minute, rounding a fraction of a cent down", () => {
		expect(RUNNER_MINUTE_OVERAGE_PER_1000).toEqual({ usd: 1200, eur: 1100 });
		expect(runnerOverageAmountMinor(1000, "usd")).toBe(1200);
		expect(runnerOverageAmountMinor(1000, "eur")).toBe(1100);
		expect(runnerOverageAmountMinor(1, "usd")).toBe(1);
		expect(runnerOverageAmountMinor(83, "usd")).toBe(99);
	});

	it("charges nothing for zero, negative or non-numeric minutes", () => {
		expect(runnerOverageAmountMinor(0, "usd")).toBe(0);
		expect(runnerOverageAmountMinor(-5, "eur")).toBe(0);
		expect(runnerOverageAmountMinor(Number.NaN, "usd")).toBe(0);
	});
});
