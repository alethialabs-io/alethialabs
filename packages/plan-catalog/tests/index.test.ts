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
	EUR_BILLING_COUNTRIES,
	formatRunnerMinuteRate,
	formatSeatPrice,
	PAID_AI_PLANS,
	PAID_PLANS,
	PLAN_CATALOG,
	planMeta,
	planUnitAmountCents,
	RUNNER_MINUTE_OVERAGE_PER_1000,
	resolveCurrency,
	runnerOverageAmountMinor,
} from "../src/index";

describe("planMeta", () => {
	it("resolves each known plan to its display entry", () => {
		expect(planMeta("community").name).toBe("Hobby");
		expect(planMeta("pro").name).toBe("Pro");
		expect(planMeta("enterprise").name).toBe("Enterprise");
	});

	it("carries exactly the catalog ids; the pre-#7989 `team` is no plan id (#8323)", () => {
		expect(PLAN_CATALOG.map((p) => p.id)).toEqual(["community", "pro", "enterprise"]);
		// @ts-expect-error — `team` is not a PlanId any more
		expect(planMeta("team").id).toBe("community");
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

	it("marks Pro as per-seat, with included minutes and no usage credit", () => {
		const team = planMeta("pro");
		expect(team.perSeat).toBe(true);
		expect(team.priceMonthly?.usd).toBeGreaterThan(0);
		// Founder ruling 2026-12-29: "Included minutes, no credit".
		expect(JSON.stringify(PLAN_CATALOG)).not.toMatch(/usage credit|includedCredit/i);
		expect(team.checkoutFeatures?.map((f) => f.title)).toContain("Included runner-minutes");
	});

	it("prices Pro in both USD and EUR", () => {
		const team = planMeta("pro");
		expect(team.priceMonthly?.eur).toBeGreaterThan(0);
		// EUR is FX-adjusted, not parity.
		expect(team.priceMonthly?.eur).not.toBe(team.priceMonthly?.usd);
	});
});

describe("Hobby plan clouds", () => {
	it("names the five offered clouds and no hidden one", () => {
		// Written out, not rebuilt from @repo/cloud-catalog: the beta offers exactly these five
		// (Alibaba restored by the founder's ruling of 2026-12-10), and a test that recomputed the
		// label would pass on any list.
		const platform = planMeta("community").included.find((group) => group.label === "Platform");
		expect(platform?.items).toContain("Multi-cloud provisioning (AWS, GCP, Azure, Alibaba and Hetzner)");
		expect(JSON.stringify(PLAN_CATALOG)).not.toMatch(/digitalocean|civo/i);
	});
});

describe("checkoutFeaturesIn", () => {
	// The rail states the price of an extra minute in the buyer's currency, beside an order summary
	// in that currency.
	it("states Pro's extra-minute rate in the buyer's currency", () => {
		const extra = (c: "usd" | "eur") =>
			checkoutFeaturesIn(planMeta("pro"), c).find((f) => f.title === "Extra runner-minutes")?.detail;
		expect(extra("eur")).toBe("€0.011 per minute beyond the included minutes");
		expect(extra("usd")).toBe("$0.012 per minute beyond the included minutes");
	});

	// An EU consumer is shown the plan price with VAT beside the net one; the rate line follows the
	// same basis. The gross figure is the caller's (its tax helper's), never a rate the catalog applies.
	it("states the VAT-inclusive rate after the net one when the caller passes it", () => {
		const extra = checkoutFeaturesIn(planMeta("pro"), "eur", { consumerGrossPer1000: 1320 }).find(
			(f) => f.title === "Extra runner-minutes",
		)?.detail;
		expect(extra).toBe("€0.011 per minute beyond the included minutes (€0.0132 incl. VAT for EU consumers)");
	});

	it("leaves every other line as written", () => {
		const pro = planMeta("pro");
		const eur = checkoutFeaturesIn(pro, "eur");
		expect(eur.map((f) => f.title)).toEqual(pro.checkoutFeatures?.map((f) => f.title));
		const others = eur.filter((f) => f.overageRateSuffix === undefined);
		expect(others).toEqual(pro.checkoutFeatures?.filter((f) => f.overageRateSuffix === undefined));
	});
});

describe("formatRunnerMinuteRate", () => {
	it("keeps the fraction of a cent the rate is", () => {
		expect(formatRunnerMinuteRate("usd")).toBe("$0.012");
		expect(formatRunnerMinuteRate("eur")).toBe("€0.011");
	});

	// A Bulgarian reader expects the decimal comma and the symbol after the number, as `@repo/format`
	// writes every other amount on the Bulgarian purchase path.
	it("writes the number the Bulgarian way in Bulgarian", () => {
		expect(formatRunnerMinuteRate("eur", "bg")).toMatch(/^0,011\s€$/);
		expect(formatRunnerMinuteRate("usd", "bg")).toMatch(/^0,012\s\$$/);
	});

	it("formats a caller's gross figure with the same precision", () => {
		expect(formatRunnerMinuteRate("eur", "en", 1320)).toBe("€0.0132");
		expect(formatRunnerMinuteRate("usd", "en", 1440)).toBe("$0.0144");
	});
});

describe("resolveCurrency — EUR in the EU, the EEA and the four euro microstates, USD everywhere else (rulings 2026-12-29)", () => {
	const EU27 = ["AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE"];
	it.each(EU27)("EU member %s → EUR", (cc) => {
		expect(resolveCurrency(cc)).toBe("eur");
		expect(resolveCurrency(` ${cc.toLowerCase()} `)).toBe("eur");
	});
	it.each(["IS", "LI", "NO"])("EEA member %s → EUR", (cc) => {
		expect(resolveCurrency(cc)).toBe("eur");
	});
	it.each(["AD", "MC", "SM", "VA"])("euro microstate %s → EUR", (cc) => {
		expect(resolveCurrency(cc)).toBe("eur");
		expect(resolveCurrency(cc.toLowerCase())).toBe("eur");
	});
	it.each(["GB", "CH", "US", "CA", "TR", "UA", "AU", "JP", "ME", "XK"])("%s, not a EUR billing country → USD", (cc) => {
		expect(resolveCurrency(cc)).toBe("usd");
	});
	it.each([null, undefined, "", "  ", "XX", "EU", "DEU"])("unknown %s → USD", (cc) => {
		expect(resolveCurrency(cc)).toBe("usd");
	});
	it("lists exactly the EU 27, the three other EEA states and the four euro microstates", () => {
		expect([...EUR_BILLING_COUNTRIES].sort()).toEqual([...EU27, "IS", "LI", "NO", "AD", "MC", "SM", "VA"].sort());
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
