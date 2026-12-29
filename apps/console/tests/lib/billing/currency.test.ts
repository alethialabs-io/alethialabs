// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The currency lock (lib/billing/currency.ts): a live subscription's currency, read from Stripe, wins
// over the declared country. "Does not exist" binds nothing; any other read failure is not an answer,
// so the charge paths refuse (`orgSaleCurrency` throws) and the display paths fall back
// (`displaySaleCurrency`).

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	readSubscription: vi.fn(),
	stripeConfigured: true,
	country: null as string | null,
}));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
	headers: async () => ({ get: (name: string) => (name === "cf-ipcountry" ? h.country : null) }),
}));
vi.mock("@/lib/billing/config", () => ({ isStripeConfigured: () => h.stripeConfigured }));
vi.mock("@/lib/billing/subscription-cache", () => ({
	readSubscription: (...args: unknown[]) => h.readSubscription(...args),
}));

import {
	type CurrencyLockRow,
	CurrencyLockUnreadableError,
	displaySaleCurrency,
	lockedCurrency,
	orgSaleCurrency,
} from "@/lib/billing/currency";

/** A billing row with no live subscription, then whatever `over` sets. */
function row(over: Partial<CurrencyLockRow> = {}): CurrencyLockRow {
	return {
		status: "none",
		stripeSubscriptionId: null,
		stripeSubscriptionEventAt: null,
		aiSubscriptionStatus: "none",
		aiStripeSubscriptionId: null,
		aiStripeSubscriptionEventAt: null,
		...over,
	};
}

/** A Stripe error with `code`, as the SDK throws it. */
function stripeError(code: string): Error {
	return Object.assign(new Error(code), { code });
}

/** `readSubscription` answering each id from `byId`: a currency, or an error to throw. */
function answers(byId: Record<string, string | Error>): void {
	h.readSubscription.mockImplementation(async (id: string) => {
		const answer = byId[id];
		if (answer instanceof Error) throw answer;
		if (answer === undefined) throw new Error(`unexpected read of ${id}`);
		return { id, currency: answer };
	});
}

beforeEach(() => {
	h.readSubscription.mockReset();
	h.stripeConfigured = true;
	h.country = null;
});

describe("lockedCurrency", () => {
	it("is the live plan subscription's currency", async () => {
		answers({ sub_plan: "usd" });
		await expect(lockedCurrency(row({ status: "active", stripeSubscriptionId: "sub_plan" }))).resolves.toBe("usd");
	});

	it("is the AI subscription's when the plan's does not exist in Stripe", async () => {
		answers({ sub_plan: stripeError("resource_missing"), sub_ai: "eur" });
		const r = row({
			status: "active",
			stripeSubscriptionId: "sub_plan",
			aiSubscriptionStatus: "active",
			aiStripeSubscriptionId: "sub_ai",
		});
		await expect(lockedCurrency(r)).resolves.toBe("eur");
	});

	it("is null when every live subscription is gone from Stripe", async () => {
		answers({ sub_plan: stripeError("resource_missing") });
		await expect(lockedCurrency(row({ status: "past_due", stripeSubscriptionId: "sub_plan" }))).resolves.toBeNull();
	});

	it.each(["none", "canceled"] as const)("reads nothing for a subscription whose row status is %s", async (status) => {
		await expect(lockedCurrency(row({ status, stripeSubscriptionId: "sub_plan" }))).resolves.toBeNull();
		expect(h.readSubscription).not.toHaveBeenCalled();
	});

	it("is null without Stripe, and reads nothing", async () => {
		h.stripeConfigured = false;
		await expect(lockedCurrency(row({ status: "active", stripeSubscriptionId: "sub_plan" }))).resolves.toBeNull();
		expect(h.readSubscription).not.toHaveBeenCalled();
	});

	it.each([
		["a Stripe outage", stripeError("api_error")],
		["a rate limit", stripeError("rate_limit")],
		["a dropped connection", new Error("socket hang up")],
	])("throws on %s rather than guess", async (_what, err) => {
		answers({ sub_plan: err });
		await expect(lockedCurrency(row({ status: "active", stripeSubscriptionId: "sub_plan" }))).rejects.toBeInstanceOf(
			CurrencyLockUnreadableError,
		);
	});
});

describe("orgSaleCurrency — the charge paths", () => {
	it("lets the lock win over a declared EU country", async () => {
		answers({ sub_plan: "usd" });
		await expect(orgSaleCurrency(row({ status: "active", stripeSubscriptionId: "sub_plan" }), "DE")).resolves.toBe("usd");
	});

	it("decides from the declared country when nothing is live", async () => {
		await expect(orgSaleCurrency(row(), "FR")).resolves.toBe("eur");
		await expect(orgSaleCurrency(row(), "US")).resolves.toBe("usd");
	});

	it("falls back to the request's country only before a country is declared", async () => {
		h.country = "NL";
		await expect(orgSaleCurrency(null, null)).resolves.toBe("eur");
		await expect(orgSaleCurrency(null, "CH")).resolves.toBe("usd");
	});

	it("refuses, with a sentence the buyer can read, when the lock cannot be read", async () => {
		answers({ sub_plan: stripeError("api_error") });
		await expect(orgSaleCurrency(row({ status: "active", stripeSubscriptionId: "sub_plan" }), "DE")).rejects.toThrow(
			/could not confirm your current subscription's billing currency/,
		);
	});
});

describe("displaySaleCurrency — the display paths", () => {
	it("falls back to the declared country when the lock cannot be read", async () => {
		answers({ sub_plan: stripeError("api_error") });
		await expect(displaySaleCurrency(row({ status: "active", stripeSubscriptionId: "sub_plan" }), "DE")).resolves.toBe("eur");
	});

	it("still answers with the lock when it can be read", async () => {
		answers({ sub_plan: "usd" });
		await expect(displaySaleCurrency(row({ status: "active", stripeSubscriptionId: "sub_plan" }), "DE")).resolves.toBe("usd");
	});
});
