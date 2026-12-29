// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Bulgarian catalog swaps words and nothing else: every price, id and flag is the English
// entry's own, and every list is as long as its English one — so a feature added in English and
// forgotten in ./src/bg.ts fails here rather than vanishing from the Bulgarian pricing page.

import { describe, expect, it } from "vitest";
import {
	AI_PLAN_CATALOG,
	checkoutFeaturesIn,
	formatSeatPrice,
	localizeAiPlan,
	localizePlan,
	monthlyPriceLabel,
	notOnSaleCopy,
	PLAN_CATALOG,
	paidAvailabilityCopy,
	releaseStageLine,
} from "../src/index";

const CYRILLIC = /[а-яА-Я]/;
const day = (iso: string): string => iso;

describe("localizePlan", () => {
	it("returns the English entry itself in English", () => {
		for (const plan of PLAN_CATALOG) expect(localizePlan(plan, "en")).toBe(plan);
	});

	it("keeps every number, id and flag, and translates the words", () => {
		for (const plan of PLAN_CATALOG) {
			const bg = localizePlan(plan, "bg");
			expect(bg.id).toBe(plan.id);
			expect(bg.name).toBe(plan.name);
			expect(bg.priceMonthly).toEqual(plan.priceMonthly);
			expect(bg.perSeat).toBe(plan.perSeat);
			expect(bg.paid).toBe(plan.paid);
			expect(bg.tagline).toMatch(CYRILLIC);
			expect(bg.priceLabel).toMatch(CYRILLIC);
		}
	});

	it("has a Bulgarian line for every English line", () => {
		for (const plan of PLAN_CATALOG) {
			const bg = localizePlan(plan, "bg");
			expect(bg.highlights).toHaveLength(plan.highlights.length);
			expect(bg.included.map((g) => g.items.length)).toEqual(plan.included.map((g) => g.items.length));
			expect(bg.checkoutFeatures?.length).toBe(plan.checkoutFeatures?.length);
			expect(bg.checkoutFeatures?.map((f) => f.overageRateSuffix !== undefined)).toEqual(
				plan.checkoutFeatures?.map((f) => f.overageRateSuffix !== undefined),
			);
		}
	});

	it("restates the extra-minute rate in the buyer's currency, in Bulgarian", () => {
		const pro = PLAN_CATALOG.find((p) => p.id === "pro");
		if (!pro) throw new Error("no pro plan");
		const extra = checkoutFeaturesIn(localizePlan(pro, "bg"), "eur", { locale: "bg" }).find(
			(f) => f.overageRateSuffix !== undefined,
		);
		expect(extra?.detail).toMatch(/^0,011\s€ на минута над включените минути$/);
		const consumer = checkoutFeaturesIn(localizePlan(pro, "bg"), "eur", { locale: "bg", consumerGrossPer1000: 1320 }).find(
			(f) => f.overageRateSuffix !== undefined,
		);
		expect(consumer?.detail).toMatch(/^0,011\s€ на минута над включените минути \(0,0132\s€ с ДДС за потребители в ЕС\)$/);
	});
});

describe("localizeAiPlan", () => {
	it("translates the words of every AI tier and keeps its price", () => {
		for (const tier of AI_PLAN_CATALOG) {
			expect(localizeAiPlan(tier, "en")).toBe(tier);
			const bg = localizeAiPlan(tier, "bg");
			expect(bg.priceMonthly).toEqual(tier.priceMonthly);
			expect(bg.name).toBe(tier.name);
			expect(bg.advisor).toMatch(CYRILLIC);
			expect(bg.highlights).toHaveLength(tier.highlights.length);
		}
	});

	it("names no model in Bulgarian either", () => {
		const text = AI_PLAN_CATALOG.map((t) => JSON.stringify(localizeAiPlan(t, "bg"))).join(" ");
		expect(text).not.toMatch(/sonnet|opus|haiku|executor/i);
	});
});

describe("price labels in Bulgarian", () => {
	it("writes the per-seat and monthly units in Bulgarian", () => {
		expect(formatSeatPrice(2000, "usd", "month")).toBe("$20 / seat / mo");
		expect(formatSeatPrice(1800, "eur", "month", "bg")).toBe("€18 / място / мес.");
		expect(formatSeatPrice(1800, "eur", "year", "bg")).toBe("€18 / място / год.");
		const plus = AI_PLAN_CATALOG.find((t) => t.id === "ai_plus");
		const free = AI_PLAN_CATALOG.find((t) => t.id === "ai_free");
		if (!plus || !free) throw new Error("missing AI tier");
		expect(monthlyPriceLabel(plus, "eur", "bg")).toBe("€18 / мес.");
		expect(monthlyPriceLabel(localizeAiPlan(free, "bg"), "eur", "bg")).toBe("Безплатно");
	});
});

describe("availability copy in Bulgarian", () => {
	it("says the open state, the VAT rule and the stage in Bulgarian", () => {
		const copy = paidAvailabilityCopy({ status: "open" }, day, {
			stage: "Early Access",
			openMarkets: "фирми в България",
		}, "bg");
		expect(copy.notice).toBe("Early Access е отворен за фирми в България, без гарантирана наличност (SLA)");
		expect(copy.proBilling).toContain("Цените са без ДДС");
		expect(copy.aiBilling).toContain("Цените са без ДДС");
	});

	it("says the announced and closed states in Bulgarian", () => {
		const announced = notOnSaleCopy({ status: "announced", from: "2027-01-01" }, day, "bg");
		expect(announced.notice).toBe("Платените планове са достъпни от 2027-01-01");
		expect(announced.body).toContain("Hobby остава безплатен");
		const closed = paidAvailabilityCopy({ status: "closed" }, day, { stage: "Early Access", openMarkets: null }, "bg");
		expect(closed.notice).toBe("Все още не се продава");
		expect(closed.onSale).toBe(false);
	});

	it("writes the stage line in Bulgarian", () => {
		expect(releaseStageLine({ stage: "Early Access", openMarkets: null }, "bg")).toBe(
			"Без гарантирана наличност (SLA) по време на Early Access.",
		);
		expect(releaseStageLine({ stage: "Early Access", openMarkets: "фирми в България" }, "bg")).toBe(
			"Early Access е отворен за фирми в България, без гарантирана наличност (SLA).",
		);
	});
});
