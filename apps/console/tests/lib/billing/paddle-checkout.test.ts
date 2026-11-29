// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Paddle checkout (L4): the transaction is created server-side from the configured catalog, carries
// the custom_data contract L3 parses, and attaches the customer records when they could be made. The
// fake client answers through the REAL response schemas, so a shape the adapter cannot read fails here.

import { describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { PaddleApiError, type PaddleClient, type PaddleRequest, parsePaddleData } from "@/lib/billing/paddle/api";
import {
	checkoutCustomData,
	createCheckoutTransaction,
	deferredPlanItem,
	deferredPlanItems,
	ensurePaddleCustomer,
	MAX_TRIAL_DAYS,
	type PaddleCatalogPrice,
	PaddleCatalogError,
	preparePaddleCustomer,
	transactionItems,
	trialDaysUntil,
} from "@/lib/billing/paddle/checkout";
import type { PaddleConfig } from "@/lib/billing/paddle/config";
import { catalogItemForLinePrice, DEFERRED_PRICE_MARKER, parseCustomData } from "@/lib/billing/paddle/events";
import { startPaddlePurchase } from "@/lib/billing/paddle/provider";
import { CATALOG, PRICE_AI_MAX, PRICE_TEAM } from "../../fixtures/paddle-events";

vi.mock("@/lib/observability/log", () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const ORDER = "33333333-3333-4333-8333-333333333333";

/** A config carrying the catalog and a credits product. */
function config(): PaddleConfig {
	return {
		environment: "sandbox",
		apiKey: "pdl_sdbx_apikey_x",
		webhookSecret: "secret",
		clientToken: "test_client",
		prices: CATALOG.prices,
		products: { aiCredits: "pro_01credits" },
		appUrl: "https://console.example.invalid",
	};
}

/** A fake client: records each request and answers from `respond` (a `{ data }` envelope), parsed as the real client does. */
function fakeClient(respond: (req: PaddleRequest) => unknown): { client: PaddleClient; calls: PaddleRequest[] } {
	const calls: PaddleRequest[] = [];
	const client: PaddleClient = {
		environment: "sandbox",
		async request<T extends z.ZodType>(req: PaddleRequest, data: T): Promise<z.infer<T>> {
			calls.push(req);
			return parsePaddleData(data, respond(req));
		},
		getEventTypes: async () => [],
	};
	return { client, calls };
}

/** The request bodies sent to `path`. */
function bodiesTo(calls: PaddleRequest[], method: string, path: string): unknown[] {
	return calls.filter((c) => c.method === method && c.path === path).map((c) => c.body);
}

describe("transactionItems", () => {
	it("prices Pro per seat from the configured catalog", () => {
		expect(transactionItems({ kind: "plan", plan: "team", seats: 4 }, config())).toEqual([
			{ price_id: PRICE_TEAM, quantity: 4 },
		]);
		expect(transactionItems({ kind: "plan", plan: "team" }, config())).toEqual([{ price_id: PRICE_TEAM, quantity: 1 }]);
	});

	it("prices an AI tier at quantity 1", () => {
		expect(transactionItems({ kind: "ai_tier", tier: "ai_max" }, config())).toEqual([
			{ price_id: PRICE_AI_MAX, quantity: 1 },
		]);
	});

	it("prices a credit pack as one non-catalog USD line on the credits product", () => {
		const items = transactionItems({ kind: "credit_pack", credits: 5000 }, config(), {
			credits: 5000,
			amountCents: 1900,
		});
		expect(items).toEqual([
			{
				quantity: 1,
				price: expect.objectContaining({
					product_id: "pro_01credits",
					unit_price: { amount: "1900", currency_code: "USD" },
					tax_mode: "account_setting",
				}),
			},
		]);
	});

	it("refuses what the catalog cannot price", () => {
		const noAi = { ...config(), prices: { team: PRICE_TEAM } };
		expect(() => transactionItems({ kind: "ai_tier", tier: "ai_plus" }, noAi)).toThrow(PaddleCatalogError);
		const noProduct = { ...config(), products: {} };
		expect(() =>
			transactionItems({ kind: "credit_pack", credits: 5000 }, noProduct, { credits: 5000, amountCents: 1900 }),
		).toThrow(PaddleCatalogError);
		// A pack whose price does not match the item is never sold.
		expect(() =>
			transactionItems({ kind: "credit_pack", credits: 5000 }, config(), { credits: 20000, amountCents: 5900 }),
		).toThrow(PaddleCatalogError);
	});
});

describe("checkoutCustomData", () => {
	it("writes the camelCase contract the webhook parses, for each kind", () => {
		const plan = checkoutCustomData({ organizationId: ORG, userId: USER, item: { kind: "plan", plan: "team" }, commerceOrderId: ORDER });
		expect(plan).toEqual({ organizationId: ORG, userId: USER, commerceOrderId: ORDER, kind: "plan", plan: "team" });
		const tier = checkoutCustomData({ organizationId: ORG, userId: USER, item: { kind: "ai_tier", tier: "ai_plus" } });
		expect(tier).toEqual({ organizationId: ORG, userId: USER, kind: "ai_tier", plan: "ai_plus" });
		const pack = checkoutCustomData({ organizationId: ORG, userId: USER, item: { kind: "credit_pack", credits: 5000 } });
		expect(pack).toEqual({ organizationId: ORG, userId: USER, kind: "credit_pack", credits: 5000 });
		// L3's parser reads each one back unchanged.
		for (const data of [plan, tier, pack]) expect(parseCustomData(data)).toEqual(data);
	});
});

describe("ensurePaddleCustomer", () => {
	it("reuses the customer named in Paddle's conflict answer", async () => {
		const { client } = fakeClient(() => {
			throw new PaddleApiError(
				"http",
				"Paddle POST /customers → 409 customer_already_exists: customer email conflicts with customer of id ctm_01existing",
				{ status: 409, code: "customer_already_exists" },
			);
		});
		await expect(ensurePaddleCustomer(client, { email: "a@example.com" })).resolves.toBe("ctm_01existing");
	});

	it("uses the org's known customer without asking Paddle", async () => {
		const { client, calls } = fakeClient(() => ({}));
		await expect(ensurePaddleCustomer(client, { email: "a@example.com", existing: { customerId: "ctm_known" } })).resolves.toBe(
			"ctm_known",
		);
		expect(calls).toHaveLength(0);
	});
});

describe("preparePaddleCustomer", () => {
	it("creates the customer, address and business, and continues without a step that fails", async () => {
		const skipped: string[] = [];
		const { client, calls } = fakeClient((req) => {
			if (req.path === "/customers") return { data: { id: "ctm_1" } };
			if (req.path === "/customers/ctm_1/addresses") return { data: { id: "add_1" } };
			throw new PaddleApiError("http", "business refused", { status: 400, code: "bad_request" });
		});
		const refs = await preparePaddleCustomer(
			client,
			{
				email: "a@example.com",
				name: "Acme",
				address: { countryCode: "de", postalCode: "10115", city: "Berlin", line1: "Str 1" },
				business: { name: "Acme GmbH", taxIdentifier: "DE123456789" },
			},
			(step) => skipped.push(step),
		);
		expect(refs).toEqual({ customerId: "ctm_1", addressId: "add_1", businessId: null });
		expect(skipped).toEqual(["business"]);
		expect(bodiesTo(calls, "POST", "/customers/ctm_1/addresses")).toEqual([
			{ country_code: "DE", postal_code: "10115", city: "Berlin", first_line: "Str 1" },
		]);
	});
});

describe("createCheckoutTransaction", () => {
	it("sends the items, custom_data and customer records, and returns only the id", async () => {
		const { client, calls } = fakeClient(() => ({ data: { id: "txn_01abc", status: "ready" } }));
		const created = await createCheckoutTransaction(client, {
			items: [{ price_id: PRICE_TEAM, quantity: 2 }],
			customData: { organizationId: ORG, kind: "plan", plan: "team" },
			customer: { customerId: "ctm_1", addressId: "add_1", businessId: "biz_1" },
		});
		expect(created).toEqual({ transactionId: "txn_01abc", deferredPriceId: null });
		expect(bodiesTo(calls, "POST", "/transactions")).toEqual([
			{
				items: [{ price_id: PRICE_TEAM, quantity: 2 }],
				custom_data: { organizationId: ORG, kind: "plan", plan: "team" },
				collection_mode: "automatic",
				customer_id: "ctm_1",
				address_id: "add_1",
				business_id: "biz_1",
			},
		]);
	});

	it("never attaches a business without an address", async () => {
		const { client, calls } = fakeClient(() => ({ data: { id: "txn_01abc", status: "draft" } }));
		await createCheckoutTransaction(client, {
			items: [{ price_id: PRICE_TEAM, quantity: 1 }],
			customData: { organizationId: ORG, kind: "plan", plan: "team" },
			customer: { customerId: "ctm_1", addressId: null, businessId: "biz_1" },
		});
		expect(bodiesTo(calls, "POST", "/transactions")[0]).toEqual({
			items: [{ price_id: PRICE_TEAM, quantity: 1 }],
			custom_data: { organizationId: ORG, kind: "plan", plan: "team" },
			collection_mode: "automatic",
			customer_id: "ctm_1",
		});
	});
});

describe("startPaddlePurchase (the adapter's startPurchase)", () => {
	it("returns the transaction to open with the client token, and the customer refs for the row", async () => {
		const { client, calls } = fakeClient((req) => {
			if (req.path === "/customers") return { data: { id: "ctm_1" } };
			if (req.path === "/transactions") return { data: { id: "txn_01pack", status: "ready" } };
			return { data: { id: "add_1" } };
		});
		const start = await startPaddlePurchase(
			{
				organizationId: ORG,
				userId: USER,
				item: { kind: "credit_pack", credits: 5000 },
				commerceOrderId: ORDER,
				returnUrl: "https://console.example.invalid/billing",
				buyer: { email: "a@example.com", address: { countryCode: "US", postalCode: "94105" } },
			},
			{ config, nowMs: () => 0, client: () => client },
		);
		expect(start).toEqual({
			kind: "paddle_checkout",
			transactionId: "txn_01pack",
			clientToken: "test_client",
			environment: "sandbox",
			customer: { customerId: "ctm_1", addressId: "add_1", businessId: null },
		});
		const [txn] = bodiesTo(calls, "POST", "/transactions");
		expect(txn).toMatchObject({
			custom_data: { organizationId: ORG, userId: USER, commerceOrderId: ORDER, kind: "credit_pack", credits: 5000 },
		});
	});

	it("refuses an uncatalogued item before any customer record is written", async () => {
		const { client, calls } = fakeClient(() => ({ data: { id: "x" } }));
		await expect(
			startPaddlePurchase(
				{ organizationId: ORG, userId: USER, item: { kind: "credit_pack", credits: 7 }, returnUrl: "https://x.invalid", buyer: { email: "a@example.com" } },
				{ config, nowMs: () => 0, client: () => client },
			),
		).rejects.toBeInstanceOf(PaddleCatalogError);
		expect(calls).toHaveLength(0);
	});
});

describe("the deferred first charge (#8019, keep Pro while a gift runs)", () => {
	const DAY = 86_400_000;
	const NOW = new Date("2026-11-28T12:00:00.000Z");
	const GIFT_END = new Date("2027-02-28T09:30:00.000Z");

	/** The configured Pro price as Paddle answers `GET /prices/{id}`. */
	function catalogPrice(over: Partial<PaddleCatalogPrice> = {}): PaddleCatalogPrice {
		return {
			id: PRICE_TEAM,
			product_id: "pro_01team",
			name: "Alethia Pro",
			description: "Pro, per seat",
			billing_cycle: { interval: "month", frequency: 1 },
			trial_period: null,
			tax_mode: "account_setting",
			unit_price: { amount: "1800", currency_code: "USD" },
			unit_price_overrides: [{ country_codes: ["DE", "BG"], unit_price: { amount: "1800", currency_code: "EUR" } }],
			quantity: { minimum: 1, maximum: 100 },
			status: "active",
			...over,
		};
	}

	it("rounds the trial UP to whole days, so the first charge is never before the gift's end", () => {
		const days = trialDaysUntil(GIFT_END, NOW);
		expect(days).toBe(92);
		if (days === null) throw new Error("unreachable");
		expect(NOW.getTime() + days * DAY).toBeGreaterThanOrEqual(GIFT_END.getTime());
		expect(NOW.getTime() + (days - 1) * DAY).toBeLessThan(GIFT_END.getTime());
		expect(trialDaysUntil(new Date(NOW.getTime() + 1), NOW)).toBe(1);
	});

	it("has nothing to defer to a past date, and refuses a date past Paddle's longest trial", () => {
		expect(trialDaysUntil(NOW, NOW)).toBeNull();
		expect(trialDaysUntil(new Date(NOW.getTime() - DAY), NOW)).toBeNull();
		expect(trialDaysUntil(new Date(NOW.getTime() + MAX_TRIAL_DAYS * DAY), NOW)).toBe(MAX_TRIAL_DAYS);
		expect(trialDaysUntil(new Date(NOW.getTime() + MAX_TRIAL_DAYS * DAY + 1), NOW)).toBeNull();
	});

	it("copies the catalog price's amounts, overrides, cycle and tax mode, adds the trial and the marker", () => {
		const line = deferredPlanItem(catalogPrice(), 4, 92);
		expect(line).toEqual({
			quantity: 4,
			price: {
				name: "Alethia Pro",
				description: expect.stringContaining(PRICE_TEAM),
				product_id: "pro_01team",
				unit_price: { amount: "1800", currency_code: "USD" },
				unit_price_overrides: [{ country_codes: ["DE", "BG"], unit_price: { amount: "1800", currency_code: "EUR" } }],
				billing_cycle: { interval: "month", frequency: 1 },
				trial_period: { interval: "day", frequency: 92 },
				tax_mode: "account_setting",
				quantity: { minimum: 1, maximum: 100 },
				custom_data: { [DEFERRED_PRICE_MARKER]: PRICE_TEAM },
			},
		});
		// What the webhook later reads back off the subscription line is Pro.
		expect(catalogItemForLinePrice({ id: "pri_01new", custom_data: line.price.custom_data }, config())).toEqual({
			slot: "plan",
			plan: "team",
		});
	});

	it("refuses a catalog price it cannot copy faithfully", () => {
		expect(() => deferredPlanItem(catalogPrice({ billing_cycle: null }), 1, 5)).toThrow(PaddleCatalogError);
		expect(() => deferredPlanItem(catalogPrice({ trial_period: { interval: "day", frequency: 7 } }), 1, 5)).toThrow(
			PaddleCatalogError,
		);
		expect(() => deferredPlanItem(catalogPrice({ status: "archived" }), 1, 5)).toThrow(PaddleCatalogError);
	});

	it("reads the configured price from Paddle, and refuses before asking when the date cannot be deferred to", async () => {
		const { client, calls } = fakeClient(() => ({ data: catalogPrice() }));
		const items = await deferredPlanItems(client, config(), { seats: 2, firstChargeAt: GIFT_END, now: NOW });
		expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET /prices/${PRICE_TEAM}`]);
		expect(items).toEqual([expect.objectContaining({ quantity: 2 })]);

		const past = fakeClient(() => ({ data: catalogPrice() }));
		await expect(deferredPlanItems(past.client, config(), { seats: 2, firstChargeAt: NOW, now: NOW })).rejects.toBeInstanceOf(
			PaddleCatalogError,
		);
		expect(past.calls).toHaveLength(0);

		const other = fakeClient(() => ({ data: catalogPrice({ id: "pri_other" }) }));
		await expect(
			deferredPlanItems(other.client, config(), { seats: 2, firstChargeAt: GIFT_END, now: NOW }),
		).rejects.toBeInstanceOf(PaddleCatalogError);
	});

	/** Paddle's answer to the deferred checkout's `POST /transactions`: the copy now has a price id. */
	const keepTxn = (items: unknown[]) => ({ data: { id: "txn_01keep", status: "ready", items } });
	const markedLine = (id: string, base = PRICE_TEAM) => ({ quantity: 4, price: { id, custom_data: { [DEFERRED_PRICE_MARKER]: base } } });

	it("startPaddlePurchase sells a plan with firstChargeAt on the trial copy, never the catalog price", async () => {
		const { client, calls } = fakeClient((req) => {
			if (req.method === "GET") return { data: catalogPrice() };
			if (req.path === "/transactions") return keepTxn([markedLine("pri_01copy")]);
			return { data: { id: "x" } };
		});
		const start = await startPaddlePurchase(
			{
				organizationId: ORG,
				userId: USER,
				item: { kind: "plan", plan: "team", seats: 4, firstChargeAt: GIFT_END },
				commerceOrderId: ORDER,
				returnUrl: "https://console.example.invalid/billing",
			},
			{ config, nowMs: () => NOW.getTime(), client: () => client },
		);
		expect(start).toMatchObject({ kind: "paddle_checkout", transactionId: "txn_01keep", deferredPriceId: "pri_01copy" });
		const [txn] = bodiesTo(calls, "POST", "/transactions");
		expect(txn).toMatchObject({
			collection_mode: "automatic",
			items: [{ quantity: 4, price: expect.objectContaining({ trial_period: { interval: "day", frequency: 92 } }) }],
			custom_data: { organizationId: ORG, kind: "plan", plan: "team", commerceOrderId: ORDER },
		});
		expect(JSON.stringify(txn)).not.toContain(`"price_id"`);
	});

	it("refuses a created transaction that does not carry exactly one marked copy", async () => {
		const request = { items: [deferredPlanItem(catalogPrice(), 4, 92)], customData: { organizationId: ORG, kind: "plan" as const, plan: "team" }, customer: null };
		for (const items of [[], [markedLine(PRICE_TEAM)], [markedLine("pri_a"), markedLine("pri_b")], [markedLine("pri_a", "pri_other")]]) {
			const { client } = fakeClient(() => keepTxn(items));
			await expect(createCheckoutTransaction(client, request)).rejects.toBeInstanceOf(PaddleCatalogError);
		}
		const { client } = fakeClient(() => keepTxn([markedLine("pri_01copy")]));
		expect(await createCheckoutTransaction(client, request)).toEqual({ transactionId: "txn_01keep", deferredPriceId: "pri_01copy" });
	});
});
