// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/billing/sale-prices.ts: a new sale uses the active Price holding the line's sell-now lookup key
// ONLY when that Price matches the catalog (line and version tags, currency, interval, amounts), and
// the configured STRIPE_PRICE_* ids otherwise; a plan's seat and meter come from one catalog version;
// and a purchase is bound to the quote its buyer was shown. Boundaries: the Stripe client, the billing
// config, the operator alert and the logger.

import { beforeEach, describe, expect, it, vi } from "vitest";

const list = vi.fn();

vi.mock("@/lib/billing/stripe", () => ({
	getStripe: () => ({ prices: { list } }),
}));
vi.mock("@/lib/billing/config", () => ({
	priceIdForPlan: (plan: string) => `env_${plan}`,
	meterPriceIdForPlan: (plan: string) => (plan === "pro" ? "env_meter_pro" : undefined),
	aiPriceIdForTier: (tier: string) => `env_${tier}`,
}));
vi.mock("@/lib/billing/operator-alert", () => ({ alertOperator: vi.fn(async () => true) }));
vi.mock("@/lib/observability/log", () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { alertOperator } from "@/lib/billing/operator-alert";
import {
	bindQuote,
	forgetSalePrices,
	PriceChangedError,
	resolveAiSale,
	resolvePlanSale,
	SALE_PRICE_LOOKUP_TIMEOUT_MS,
	SALE_PRICE_TTL_MS,
	SALE_UNAVAILABLE,
	saleQuote,
	SaleRefusedError,
	SaleVersionMismatchError,
} from "@/lib/billing/sale-prices";
import { SERVER_STARTED_SALE } from "@/lib/billing/server-started-sale";
import { log } from "@/lib/observability/log";
import { KEY, matching } from "./sale-price-fixtures";

/** Every line's sell-now Price, as stripe:setup leaves the account. */
const ALL_KEYED = [
	matching("price_pro_key", "pro"),
	matching("price_meter_key", "runner_minutes"),
	matching("price_ai_plus_key", "ai_plus"),
	matching("price_ai_max_key", "ai_max"),
];

beforeEach(() => {
	forgetSalePrices();
	list.mockReset();
	vi.mocked(log.warn).mockClear();
	vi.mocked(alertOperator).mockClear();
});

describe("by lookup key", () => {
	it("sells the matching Price holding each sell-now key, read in one call, with its catalog version", async () => {
		list.mockResolvedValue({ data: ALL_KEYED, has_more: false });
		expect(await resolvePlanSale("pro")).toEqual({
			plan: "pro",
			seat: "price_pro_key",
			meter: "price_meter_key",
			version: "1",
		});
		expect(await resolveAiSale("ai_plus")).toEqual({ tier: "ai_plus", price: "price_ai_plus_key", version: "1" });
		expect(await resolveAiSale("ai_max")).toEqual({ tier: "ai_max", price: "price_ai_max_key", version: "1" });
		expect(list).toHaveBeenCalledTimes(1);
		expect(list).toHaveBeenCalledWith(
			{
				lookup_keys: Object.values(KEY),
				active: true,
				limit: 4,
				expand: ["data.currency_options", "data.tiers"],
			},
			{ timeout: SALE_PRICE_LOOKUP_TIMEOUT_MS, maxNetworkRetries: 0 },
		);
		expect(alertOperator).not.toHaveBeenCalled();
	});

	it("reuses the answer for the TTL, then asks Stripe again", async () => {
		list.mockResolvedValue({ data: ALL_KEYED, has_more: false });
		const t0 = 1_000_000;
		expect((await resolveAiSale("ai_plus", t0)).price).toBe("price_ai_plus_key");
		expect((await resolveAiSale("ai_plus", t0 + SALE_PRICE_TTL_MS - 1)).price).toBe("price_ai_plus_key");
		expect(list).toHaveBeenCalledTimes(1);
		list.mockResolvedValue({ data: [matching("price_ai_plus_v2", "ai_plus")], has_more: false });
		expect((await resolveAiSale("ai_plus", t0 + SALE_PRICE_TTL_MS)).price).toBe("price_ai_plus_v2");
		expect(list).toHaveBeenCalledTimes(2);
	});
});

describe("a keyed Price that does not match the catalog is not sold", () => {
	const cases: { name: string; price: object }[] = [
		{ name: "untagged", price: { ...matching("p", "ai_plus"), metadata: {} } },
		{ name: "tagged for another line", price: { ...matching("p", "ai_plus"), metadata: { alethia_line: "ai_max", alethia_catalog_version: "1" } } },
		{ name: "tagged with another catalog version", price: { ...matching("p", "ai_plus"), metadata: { alethia_line: "ai_plus", alethia_catalog_version: "2" } } },
		{ name: "another USD amount", price: { ...matching("p", "ai_plus"), unit_amount: 1 } },
		{ name: "another EUR amount", price: { ...matching("p", "ai_plus"), currency_options: { eur: { unit_amount: 1 } } } },
		{ name: "no EUR option", price: { ...matching("p", "ai_plus"), currency_options: {} } },
		{ name: "another base currency", price: { ...matching("p", "ai_plus"), currency: "eur" } },
		{ name: "another interval", price: { ...matching("p", "ai_plus"), recurring: { interval: "year", usage_type: "licensed" } } },
		{ name: "archived", price: { ...matching("p", "ai_plus"), active: false } },
	];
	for (const c of cases) {
		it(`${c.name}: the configured id is sold, and the operator is alerted`, async () => {
			list.mockResolvedValue({ data: [{ ...c.price, lookup_key: KEY.ai_plus }], has_more: false });
			expect(await resolveAiSale("ai_plus")).toEqual({ tier: "ai_plus", price: "env_ai_plus", version: null });
			expect(alertOperator).toHaveBeenCalledWith(
				expect.objectContaining({ title: "Sell-now price does not match the catalog", subject: { type: "price", id: "p" } }),
			);
		});
	}

	it("a meter Price with other tiers is not sold, and its plan sells the configured pair", async () => {
		const meter = matching("price_meter_bad", "runner_minutes");
		list.mockResolvedValue({
			data: [matching("price_pro_key", "pro"), { ...meter, tiers: [{ up_to: 1, unit_amount: 0, unit_amount_decimal: "0" }] }],
			has_more: false,
		});
		expect(await resolvePlanSale("pro")).toEqual({ plan: "pro", seat: "env_pro", meter: "env_meter_pro", version: null });
	});

	it("alerts once per Price and reason, however many sales read it", async () => {
		list.mockResolvedValue({ data: [{ ...matching("p", "ai_plus"), unit_amount: 1 }], has_more: false });
		await resolveAiSale("ai_plus", 0);
		await resolveAiSale("ai_plus", SALE_PRICE_TTL_MS + 1);
		expect(alertOperator).toHaveBeenCalledTimes(1);
	});

	it("ignores a versioned key: only the sell-now key sells", async () => {
		list.mockResolvedValue({ data: [matching("price_retired", "ai_plus", `${KEY.ai_plus}__v1`)], has_more: false });
		expect((await resolveAiSale("ai_plus")).price).toBe("env_ai_plus");
	});
});

describe("a plan's seat and meter come from one catalog version", () => {
	it("one keyed and one not: BOTH come from the configured pair, never a mix", async () => {
		list.mockResolvedValue({ data: [matching("price_pro_key", "pro")], has_more: false });
		expect(await resolvePlanSale("pro")).toEqual({ plan: "pro", seat: "env_pro", meter: "env_meter_pro", version: null });
		list.mockResolvedValue({ data: [matching("price_meter_key", "runner_minutes")], has_more: false });
		forgetSalePrices();
		expect(await resolvePlanSale("pro")).toEqual({ plan: "pro", seat: "env_pro", meter: "env_meter_pro", version: null });
	});

	it("refuses a sale whose two keyed Prices carry different versions", () => {
		expect(new SaleVersionMismatchError("a", "b")).toBeInstanceOf(Error);
	});
});

describe("when Stripe cannot be asked", () => {
	it("uses the configured ids, warns, and does not cache the failure", async () => {
		list.mockRejectedValueOnce(new Error("network down"));
		expect(await resolvePlanSale("pro")).toEqual({ plan: "pro", seat: "env_pro", meter: "env_meter_pro", version: null });
		expect(log.warn).toHaveBeenCalledWith(
			expect.stringContaining("lookup failed"),
			expect.objectContaining({ error: "network down" }),
		);
		list.mockResolvedValue({ data: ALL_KEYED, has_more: false });
		expect((await resolvePlanSale("pro")).seat).toBe("price_pro_key");
	});

	it("Enterprise is never looked up by key: its price is per contract", async () => {
		list.mockResolvedValue({ data: ALL_KEYED, has_more: false });
		expect(await resolvePlanSale("enterprise")).toEqual({ plan: "enterprise", seat: "env_enterprise", meter: undefined, version: null });
		expect(list).not.toHaveBeenCalled();
	});
});

describe("bindQuote: what is shown is what is charged", () => {
	const sale = { plan: "pro" as const, seat: "price_pro_key", meter: "price_meter_key", version: "1" };

	it("the quote names every Price the sale charges", () => {
		expect(saleQuote(sale)).toBe("price_pro_key+price_meter_key");
		expect(saleQuote({ tier: "ai_plus", price: "price_ai", version: "1" })).toBe("price_ai");
	});

	it("passes the quote of the sale about to be charged", () => {
		expect(() => bindQuote("price_pro_key+price_meter_key", sale)).not.toThrow();
	});

	it("refuses another sale's quote, a catalog figure (null), and a half quote", () => {
		for (const shown of ["price_pro_old+price_meter_key", null, "price_pro_key"]) {
			expect(() => bindQuote(shown, sale)).toThrow(PriceChangedError);
		}
	});

	it("refuses a missing quote; only the server's marker, which no browser can send, is unbound", () => {
		expect(() => bindQuote(undefined, sale)).toThrow(PriceChangedError);
		expect(() => bindQuote(SERVER_STARTED_SALE, sale)).not.toThrow();
	});

	it("types each refusal for the sheet: a changed price, or a sale that cannot be made now", () => {
		expect(new PriceChangedError()).toBeInstanceOf(SaleRefusedError);
		expect(new PriceChangedError().outcome).toBe("priceChanged");
		const mismatch = new SaleVersionMismatchError("price_seat", "price_meter");
		expect(mismatch).toBeInstanceOf(SaleRefusedError);
		expect(mismatch.outcome).toBe("saleUnavailable");
		expect(mismatch.message).toBe(SALE_UNAVAILABLE);
		expect(mismatch.prices).toEqual(["price_seat", "price_meter"]);
	});

	it("a Price replaced between the sheet and the purchase is refused", async () => {
		list.mockResolvedValue({ data: ALL_KEYED, has_more: false });
		const shown = saleQuote(await resolvePlanSale("pro", 0));
		// stripe:setup moves the key to a new Price; the purchase reads after the TTL.
		list.mockResolvedValue({
			data: [matching("price_pro_v2", "pro"), matching("price_meter_v2", "runner_minutes")],
			has_more: false,
		});
		const charged = await resolvePlanSale("pro", SALE_PRICE_TTL_MS + 1);
		expect(() => bindQuote(shown, charged)).toThrow(PriceChangedError);
		expect(new PriceChangedError().code).toBe("price_changed");
	});
});
