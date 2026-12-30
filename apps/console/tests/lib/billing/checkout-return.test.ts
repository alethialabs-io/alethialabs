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
	orgSlugOfNext,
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
		// A browser strips tab, CR and LF before it parses, so each of these would read as `//evil.test`.
		["/\t/evil.test", "/"],
		["/\n/evil.test", "/"],
		["/\r/evil.test", "/"],
		["/\u007f/evil.test", "/"],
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

describe("readPaymentReturn — what the billing page reads after the forward", () => {
	it("reads Stripe's client secret and the same-origin `back`", () => {
		const search = "?back=%2Facme%2F~%2Fusage&payment_intent=pi_1&payment_intent_client_secret=pi_1_secret_x";
		expect(readPaymentReturn(search)).toEqual({ kind: "returned", clientSecret: "pi_1_secret_x", back: "/acme/~/usage" });
	});

	it("drops a `back` that would leave this origin", () => {
		expect(readPaymentReturn("?back=https%3A%2F%2Fevil.test")).toEqual({ kind: "none", back: null });
		// The encoded control characters, as they arrive on the address and are decoded once.
		expect(readPaymentReturn("?back=%2F%09%2Fevil.test")).toEqual({ kind: "none", back: null });
		expect(readPaymentReturn("?back=%2F%0A%2Fevil.test")).toEqual({ kind: "none", back: null });
		expect(readPaymentReturn("?back=%2F%0D%2Fevil.test")).toEqual({ kind: "none", back: null });
		expect(readPaymentReturn("?back=%2F%2Fevil.test")).toEqual({ kind: "none", back: null });
	});
});

describe("orgSlugOfNext — the organization a return names", () => {
	it.each([
		["/acme/~/settings/billing?wizard=create-org", "acme"],
		["/acme?start=pro", "acme"],
		["/", null],
		["https://evil.test/acme", null],
		["/Not_A_Slug/x", null],
		[null, null],
	] as const)("%s → %s", (raw, expected) => {
		expect(orgSlugOfNext(raw)).toBe(expected);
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
		// The billing notice's words are the catalogue's (`checkout.outcome`); the Bulgarian says the same.
		expect(EN_MESSAGES.checkout.outcome.failed).toMatch(/Nothing was charged/);
	});
});
