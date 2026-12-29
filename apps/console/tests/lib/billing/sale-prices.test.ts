// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/billing/sale-prices.ts: a new sale uses the active Price holding the line's sell-now lookup
// key, and the configured STRIPE_PRICE_* id when no such Price answers. Boundaries: the Stripe client,
// the billing config and the logger.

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
vi.mock("@/lib/observability/log", () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import {
	forgetSalePrices,
	SALE_PRICE_LOOKUP_TIMEOUT_MS,
	SALE_PRICE_TTL_MS,
	saleMeterPriceIdForPlan,
	salePriceIdForAiTier,
	salePriceIdForLine,
	salePriceIdForPlan,
} from "@/lib/billing/sale-prices";
import { log } from "@/lib/observability/log";

/** An active Price holding `key`, tagged `line` unless `line` is null. */
function price(id: string, key: string, line: string | null) {
	return { id, lookup_key: key, metadata: line ? { alethia_line: line, alethia_catalog_version: "1" } : {} };
}

/** Every line's sell-now Price, as stripe:setup leaves the account. */
const ALL_KEYED = [
	price("price_pro_key", "alethia_pro_monthly", "pro"),
	price("price_meter_key", "alethia_runner_minutes_pro", "runner_minutes"),
	price("price_ai_plus_key", "alethia_ai_plus_monthly", "ai_plus"),
	price("price_ai_max_key", "alethia_ai_max_monthly", "ai_max"),
];

beforeEach(() => {
	forgetSalePrices();
	list.mockReset();
	vi.mocked(log.warn).mockClear();
});

describe("by lookup key", () => {
	it("sells the active Price holding each sell-now key, read in one call", async () => {
		list.mockResolvedValue({ data: ALL_KEYED, has_more: false });
		expect(await salePriceIdForPlan("pro")).toBe("price_pro_key");
		expect(await saleMeterPriceIdForPlan("pro")).toBe("price_meter_key");
		expect(await salePriceIdForAiTier("ai_plus")).toBe("price_ai_plus_key");
		expect(await salePriceIdForAiTier("ai_max")).toBe("price_ai_max_key");
		expect(list).toHaveBeenCalledTimes(1);
		expect(list).toHaveBeenCalledWith(
			{
				lookup_keys: ["alethia_pro_monthly", "alethia_runner_minutes_pro", "alethia_ai_plus_monthly", "alethia_ai_max_monthly"],
				active: true,
				limit: 4,
			},
			{ timeout: SALE_PRICE_LOOKUP_TIMEOUT_MS, maxNetworkRetries: 0 },
		);
	});

	it("an untagged Price holding the key is sold: its key names its line", async () => {
		list.mockResolvedValue({ data: [price("price_untagged", "alethia_pro_monthly", null)], has_more: false });
		expect(await salePriceIdForPlan("pro")).toBe("price_untagged");
	});

	it("reuses the answer for the TTL, then asks Stripe again", async () => {
		list.mockResolvedValue({ data: ALL_KEYED, has_more: false });
		const t0 = 1_000_000;
		expect(await salePriceIdForLine("pro", t0)).toBe("price_pro_key");
		expect(await salePriceIdForLine("pro", t0 + SALE_PRICE_TTL_MS - 1)).toBe("price_pro_key");
		expect(list).toHaveBeenCalledTimes(1);
		list.mockResolvedValue({ data: [price("price_pro_v2", "alethia_pro_monthly", "pro")], has_more: false });
		expect(await salePriceIdForLine("pro", t0 + SALE_PRICE_TTL_MS)).toBe("price_pro_v2");
		expect(list).toHaveBeenCalledTimes(2);
	});
});

describe("fallback to the configured ids", () => {
	it("uses the env id for a line whose key no active Price holds", async () => {
		list.mockResolvedValue({ data: [price("price_pro_key", "alethia_pro_monthly", "pro")], has_more: false });
		expect(await salePriceIdForPlan("pro")).toBe("price_pro_key");
		expect(await saleMeterPriceIdForPlan("pro")).toBe("env_meter_pro");
		expect(await salePriceIdForAiTier("ai_plus")).toBe("env_ai_plus");
	});

	it("uses the env id, and warns, when the Price holding a key is tagged for another line", async () => {
		list.mockResolvedValue({ data: [price("price_wrong", "alethia_pro_monthly", "ai_max")], has_more: false });
		expect(await salePriceIdForPlan("pro")).toBe("env_pro");
		expect(log.warn).toHaveBeenCalledWith(
			expect.stringContaining("tagged for another line"),
			expect.objectContaining({ price_id: "price_wrong" }),
		);
	});

	it("ignores a versioned key: only the sell-now key sells", async () => {
		list.mockResolvedValue({ data: [price("price_retired", "alethia_pro_monthly__v1", "pro")], has_more: false });
		expect(await salePriceIdForPlan("pro")).toBe("env_pro");
	});

	it("uses the env ids when Stripe fails, warns, and does not cache the failure", async () => {
		list.mockRejectedValueOnce(new Error("network down"));
		expect(await salePriceIdForPlan("pro")).toBe("env_pro");
		expect(log.warn).toHaveBeenCalledWith(
			expect.stringContaining("lookup failed"),
			expect.objectContaining({ line: "pro", error: "network down" }),
		);
		list.mockResolvedValue({ data: ALL_KEYED, has_more: false });
		expect(await salePriceIdForPlan("pro")).toBe("price_pro_key");
	});

	it("Enterprise is never looked up by key: its price is per contract", async () => {
		list.mockResolvedValue({ data: ALL_KEYED, has_more: false });
		expect(await salePriceIdForPlan("enterprise")).toBe("env_enterprise");
		expect(await saleMeterPriceIdForPlan("enterprise")).toBeUndefined();
		expect(list).not.toHaveBeenCalled();
	});
});
