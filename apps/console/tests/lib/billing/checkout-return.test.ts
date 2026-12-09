// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The full-page 3-D Secure return (lib/billing/checkout-return.ts): the return URL a confirmation
// names, what the page reads back off it, and the outcome it tells the person.

import { describe, expect, it } from "vitest";
import {
	CHECKOUT_RETURN_PATH,
	checkoutReturnUrl,
	paymentOutcomeOf,
	readPaymentReturn,
	safeNextPath,
} from "@/lib/billing/checkout-return";
import { EN_MESSAGES } from "@/i18n/messages";
import { RESERVED_SLUGS } from "@/lib/routing";

describe("safeNextPath — the return page is not an open redirect", () => {
	it.each([
		["/acme/~/settings/billing?wizard=create-org", "/acme/~/settings/billing?wizard=create-org"],
		["/", "/"],
		["https://evil.test/", "/"],
		["//evil.test/", "/"],
		["/\\evil.test", "/"],
		["javascript:alert(1)", "/"],
		["", "/"],
		[null, "/"],
	] as const)("%s → %s", (raw, expected) => {
		expect(safeNextPath(raw)).toBe(expected);
	});
});

describe("checkoutReturnUrl", () => {
	it("returns to /checkout/return on the same origin, carrying the page the purchase started on", () => {
		const url = new URL(checkoutReturnUrl("https://app.test", "/acme/~/usage?x=1"));
		expect(url.origin).toBe("https://app.test");
		expect(url.pathname).toBe(CHECKOUT_RETURN_PATH);
		expect(url.searchParams.get("next")).toBe("/acme/~/usage?x=1");
	});

	it("reserves `checkout` so no organization's slug can shadow the route", () => {
		expect(RESERVED_SLUGS.has(CHECKOUT_RETURN_PATH.split("/")[1] ?? "")).toBe(true);
	});
});

describe("readPaymentReturn", () => {
	it("reads Stripe's client secret and our `next` off the URL Stripe returns to", () => {
		const search =
			"?next=%2Facme%2F~%2Fusage&payment_intent=pi_1&payment_intent_client_secret=pi_1_secret_x&redirect_status=succeeded";
		expect(readPaymentReturn(search)).toEqual({ kind: "returned", clientSecret: "pi_1_secret_x", next: "/acme/~/usage" });
	});

	it("is nothing to look up without a client secret — and still never sends anyone off-origin", () => {
		expect(readPaymentReturn("?next=https%3A%2F%2Fevil.test&redirect_status=succeeded")).toEqual({
			kind: "none",
			next: "/",
		});
	});
});

describe("paymentOutcomeOf — the PaymentIntent's status, never redirect_status", () => {
	it.each([
		["succeeded", "succeeded"],
		["processing", "processing"],
		["requires_capture", "processing"],
		["requires_payment_method", "failed"],
		["requires_action", "failed"],
		["canceled", "failed"],
		[undefined, "failed"],
		[null, "failed"],
	] as const)("%s → %s", (status, outcome) => {
		expect(paymentOutcomeOf(status)).toBe(outcome);
	});

	it("tells a failed payment that nothing was charged", () => {
		// The page's words are the catalogue's (`checkout.return`); the Bulgarian says the same (parity test).
		expect(EN_MESSAGES.checkout.return.failed.message).toMatch(/not been charged/);
	});
});
