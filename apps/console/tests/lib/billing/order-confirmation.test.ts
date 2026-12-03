// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The consumer order confirmation (CRD art. 8(7)): which paid invoice sends it, for which order, and
// with what. The order read is a fake query builder returning the row under test; the sender is a spy.
// That a redelivered event does not reach it twice is the route's half, pinned in
// tests/lib/billing/webhook-holds.test.ts.

import type Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
	const state: { rows: unknown[]; reads: number } = { rows: [], reads: 0 };
	return state;
});
vi.mock("@/lib/db", () => {
	/** A self-returning query builder whose `limit` resolves to the rows under test. */
	const chain = {
		select: () => chain,
		from: () => chain,
		where: () => chain,
		orderBy: () => chain,
		limit: async () => {
			db.reads += 1;
			return db.rows;
		},
	};
	return { getServiceDb: () => chain };
});
const customersRetrieve = vi.hoisted(() => vi.fn());
vi.mock("@/lib/billing/stripe", () => ({
	getStripe: () => ({ customers: { retrieve: customersRetrieve } }),
}));
vi.mock("@/lib/email/billing-email", () => ({ sendOrderConfirmationEmail: vi.fn() }));

import { sendOrderConfirmationForInvoice } from "@/lib/billing/order-confirmation";
import { sendOrderConfirmationEmail } from "@/lib/email/billing-email";

const WITHDRAWAL_ENDS = new Date("2026-12-16T10:00:00Z");
const PLACED_AT = new Date("2026-12-02T10:00:00Z");

/** A recorded order row as the read selects it; a Bulgarian consumer's Pro order by default. */
function orderRow(over: Record<string, unknown> = {}) {
	return {
		organizationId: "org-1",
		capacity: "consumer",
		productId: "pro",
		renewsAutomatically: true,
		documentVersions: {
			documents: [
				{ id: "terms", version: "2026-11-23", hash: "h1" },
				{ id: "privacy", version: "2026-11-01", hash: "h2" },
			],
		},
		performanceStart: "immediate",
		withdrawalPeriodEndsAt: WITHDRAWAL_ENDS,
		billingCountry: "BG",
		placedAt: PLACED_AT,
		...over,
	};
}

/** True when a fixture carries the fields the sender reads off an invoice. */
function isInvoice(x: unknown): x is Stripe.Invoice {
	return typeof x === "object" && x !== null && "billing_reason" in x && "amount_paid" in x;
}

/** The paid first invoice of `sub_1`: €18 + 20% VAT. */
function invoice(over: Record<string, unknown> = {}): Stripe.Invoice {
	const fixture: unknown = {
		id: "in_1",
		object: "invoice",
		billing_reason: "subscription_create",
		amount_paid: 2160,
		currency: "eur",
		customer: "cus_1",
		customer_email: "buyer@example.test",
		...over,
	};
	if (!isInvoice(fixture)) throw new Error("invoice fixture is malformed");
	return fixture;
}

/** True when a fixture carries the fields the sender reads off a subscription. */
function isSubscription(x: unknown): x is Stripe.Subscription {
	return typeof x === "object" && x !== null && "id" in x && "items" in x;
}

/** The subscription the order was recorded against. */
function subscription(): Stripe.Subscription {
	const fixture: unknown = { id: "sub_1", object: "subscription", metadata: { organization_id: "org-1" }, items: { data: [] } };
	if (!isSubscription(fixture)) throw new Error("subscription fixture is malformed");
	return fixture;
}

beforeEach(() => {
	vi.clearAllMocks();
	db.rows = [orderRow()];
	db.reads = 0;
});

describe("sendOrderConfirmationForInvoice", () => {
	it("a consumer's paid first invoice sends ONE confirmation with the order's facts and the Bulgarian rights links", async () => {
		await sendOrderConfirmationForInvoice(subscription(), invoice());
		expect(sendOrderConfirmationEmail).toHaveBeenCalledTimes(1);
		expect(sendOrderConfirmationEmail).toHaveBeenCalledWith({
			organizationId: "org-1",
			billingEmail: "buyer@example.test",
			capacity: "consumer",
			productLabel: "Pro",
			consumerRightsUrl: "https://alethialabs.io/consumer-rights#bg",
			withdrawalFormUrl: "https://alethialabs.io/consumer-rights#bg-withdrawal-form",
			refundPolicyUrl: "https://alethialabs.io/refunds#bg",
			locale: "bg-BG",
			totalMinorUnits: 2160,
			currency: "eur",
			renewsAutomatically: true,
			termsVersion: "2026-11-23",
			withdrawalPeriodEndsAt: WITHDRAWAL_ENDS,
		});
	});

	it("a consumer outside Bulgaria gets the English email and rights links", async () => {
		db.rows = [orderRow({ billingCountry: "DE" })];
		await sendOrderConfirmationForInvoice(subscription(), invoice());
		expect(sendOrderConfirmationEmail).toHaveBeenCalledWith(
			expect.objectContaining({
				consumerRightsUrl: "https://alethialabs.io/consumer-rights",
				withdrawalFormUrl: "https://alethialabs.io/consumer-rights#withdrawal-form",
				refundPolicyUrl: "https://alethialabs.io/refunds",
				locale: "en",
			}),
		);
	});

	it("an organization (B2B) order sends no consumer confirmation", async () => {
		db.rows = [orderRow({ capacity: "organization", performanceStart: null, withdrawalPeriodEndsAt: null })];
		await sendOrderConfirmationForInvoice(subscription(), invoice());
		expect(sendOrderConfirmationEmail).not.toHaveBeenCalled();
	});

	it.each(["subscription_cycle", "subscription_update", "manual"])(
		"a later invoice of the same order (%s) sends nothing and reads no order",
		async (billingReason) => {
			await sendOrderConfirmationForInvoice(subscription(), invoice({ billing_reason: billingReason }));
			expect(sendOrderConfirmationEmail).not.toHaveBeenCalled();
			expect(db.reads).toBe(0);
		},
	);

	it("a $0 opening invoice (a card-less trial) is not a paid order", async () => {
		await sendOrderConfirmationForInvoice(subscription(), invoice({ amount_paid: 0 }));
		expect(sendOrderConfirmationEmail).not.toHaveBeenCalled();
	});

	it("a subscription with no recorded order sends nothing", async () => {
		db.rows = [];
		await sendOrderConfirmationForInvoice(subscription(), invoice());
		expect(sendOrderConfirmationEmail).not.toHaveBeenCalled();
	});

	it("falls back to the Stripe customer's email, and to 14 days after placing for a missing period end", async () => {
		db.rows = [orderRow({ withdrawalPeriodEndsAt: null })];
		customersRetrieve.mockResolvedValue({ id: "cus_1", deleted: false, email: "customer@example.test" });
		await sendOrderConfirmationForInvoice(subscription(), invoice({ customer_email: null }));
		expect(customersRetrieve).toHaveBeenCalledWith("cus_1");
		expect(sendOrderConfirmationEmail).toHaveBeenCalledWith(
			expect.objectContaining({
				billingEmail: "customer@example.test",
				withdrawalPeriodEndsAt: new Date("2026-12-16T10:00:00Z"),
			}),
		);
	});
});
