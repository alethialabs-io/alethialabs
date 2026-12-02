// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/billing/checkout-country.ts: a hosted Checkout whose buyer entered a billing country other than
// the declared one is refused — cancelled, alerted, never granted — and every other session is left to
// the ordinary sync.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/billing/operator-alert", () => ({ alertOperator: vi.fn(async () => true) }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));

import {
	CHECKOUT_COUNTRY_MISMATCH_STAMP,
	type CheckedSession,
	type CheckoutCountryDeps,
	checkoutCountryMismatch,
	refuseMismatchedCheckout,
} from "@/lib/billing/checkout-country";

/** A completed session with automatic tax on and the buyer's address in `country`. */
function sessionIn(country: string | null, over: { readonly [field: string]: unknown } = {}): CheckedSession {
	const details: unknown = {
		address: { country, city: null, line1: null, line2: null, postal_code: null, state: null },
		email: null,
		name: null,
		phone: null,
		tax_exempt: null,
		tax_ids: null,
	};
	const fixture: unknown = {
		id: "cs_1",
		automatic_tax: { enabled: true, liability: null, provider: null, status: "complete" },
		customer_details: details,
		amount_total: 0,
		currency: "eur",
		payment_status: "no_payment_required",
		...over,
	};
	if (!isSession(fixture)) throw new Error("session fixture is malformed");
	return fixture;
}

/** True when a fixture has the fields the check reads. */
function isSession(x: unknown): x is CheckedSession {
	return typeof x === "object" && x !== null && "id" in x && "automatic_tax" in x && "customer_details" in x;
}

/** Injected deps: the declared country, a subscription in `status`, and recorders. */
function depsWith(declared: string | null, status: "trialing" | "active" | "canceled" = "trialing") {
	const cancel = vi.fn(async () => ({}));
	const alert = vi.fn(async () => true);
	const deps: CheckoutCountryDeps = {
		declaredCountry: async () => declared,
		subscriptions: { retrieve: async (id) => ({ id, status }), cancel },
		alert,
	};
	return { deps, cancel, alert };
}

const INPUT = { orgId: "org-1", subscriptionId: "sub_1" };

describe("checkoutCountryMismatch", () => {
	it("is null when the countries agree, case and spacing aside", () => {
		expect(checkoutCountryMismatch(sessionIn("DE"), " de ")).toBeNull();
	});

	it("names both countries when they differ", () => {
		expect(checkoutCountryMismatch(sessionIn("DE"), "CH")).toEqual({ declared: "CH", checkout: "DE" });
	});

	it("checks nothing for a session without automatic tax, with no address, or with no declaration", () => {
		const untaxed = sessionIn("DE", { automatic_tax: { enabled: false, liability: null, provider: null, status: null } });
		expect(checkoutCountryMismatch(untaxed, "CH")).toBeNull();
		expect(checkoutCountryMismatch(sessionIn(null), "CH")).toBeNull();
		expect(checkoutCountryMismatch(sessionIn("DE"), null)).toBeNull();
	});
});

describe("refuseMismatchedCheckout", () => {
	it("agreeing countries: not refused, nothing cancelled or alerted", async () => {
		const { deps, cancel, alert } = depsWith("DE");
		await expect(refuseMismatchedCheckout({ ...INPUT, session: sessionIn("DE") }, deps)).resolves.toBe(false);
		expect(cancel).not.toHaveBeenCalled();
		expect(alert).not.toHaveBeenCalled();
	});

	it("a moved country: refused, the subscription cancelled with the stamp, the operator alerted", async () => {
		const { deps, cancel, alert } = depsWith("CH");
		await expect(refuseMismatchedCheckout({ ...INPUT, session: sessionIn("DE") }, deps)).resolves.toBe(true);
		expect(cancel).toHaveBeenCalledWith("sub_1", { cancellation_details: { comment: CHECKOUT_COUNTRY_MISMATCH_STAMP } });
		expect(alert).toHaveBeenCalledWith(
			expect.objectContaining({
				subject: { type: "stripe_subscription", id: "sub_1" },
				summary: expect.stringMatching(/in DE, but the organization declared CH[\s\S]*No payment was taken/),
			}),
		);
	});

	it("names a taken payment for the operator to refund", async () => {
		const { deps, alert } = depsWith("CH", "active");
		const paid = sessionIn("DE", { payment_status: "paid", amount_total: 50000, currency: "usd" });
		await refuseMismatchedCheckout({ ...INPUT, session: paid }, deps);
		expect(alert).toHaveBeenCalledWith(
			expect.objectContaining({ summary: expect.stringMatching(/payment of 50000 USD[\s\S]*refund it/) }),
		);
	});

	it("a redelivery finds it cancelled: still refused, no second cancel", async () => {
		const { deps, cancel, alert } = depsWith("CH", "canceled");
		await expect(refuseMismatchedCheckout({ ...INPUT, session: sessionIn("DE") }, deps)).resolves.toBe(true);
		expect(cancel).not.toHaveBeenCalled();
		expect(alert).toHaveBeenCalledTimes(1);
	});

	it("a session without automatic tax is never read against the declaration", async () => {
		const declaredCountry = vi.fn(async () => "CH");
		const { deps } = depsWith("CH");
		const untaxed = sessionIn("DE", { automatic_tax: { enabled: false, liability: null, provider: null, status: null } });
		await expect(refuseMismatchedCheckout({ ...INPUT, session: untaxed }, { ...deps, declaredCountry })).resolves.toBe(false);
		expect(declaredCountry).not.toHaveBeenCalled();
	});
});
