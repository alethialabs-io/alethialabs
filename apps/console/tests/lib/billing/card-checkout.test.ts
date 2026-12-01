// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Card only at launch, both halves (lib/billing/card-checkout.ts): the params every object the Payment
// Element confirms is created with, and the confirmation itself — 3-D Secure inline, a return URL only
// for a forced redirect, and a status that is not a payment never reported as one.

import type { Stripe as StripeJs, StripeElements } from "@stripe/stripe-js";
import { describe, expect, it, vi } from "vitest";
import {
	CARD_NOT_CHARGED_MESSAGE,
	CARD_PAYMENT_ELEMENT_OPTIONS,
	cardOnlyInvoicePaymentSettings,
	cardOnlyPaymentMethodTypes,
	cardOnlySubscriptionPaymentSettings,
	confirmCardPayment,
	isSettledOrSettling,
} from "@/lib/billing/card-checkout";

/** A Stripe.js double whose `confirmPayment` answers `result`. */
function stripeAnswering(result: unknown): { stripe: StripeJs; confirmPayment: ReturnType<typeof vi.fn> } {
	const confirmPayment = vi.fn(async () => result);
	// Only `confirmPayment` is driven; the rest of Stripe.js is never touched by the helper.
	const stripe = { confirmPayment } as unknown as StripeJs;
	return { stripe, confirmPayment };
}
const elements = {} as unknown as StripeElements;

describe("the server half: card is the only method", () => {
	it("names card, and only card, on a subscription mint — and still saves it for renewals", () => {
		expect(cardOnlySubscriptionPaymentSettings()).toEqual({
			save_default_payment_method: "on_subscription",
			payment_method_types: ["card"],
		});
	});

	it("names card, and only card, on a one-time invoice", () => {
		expect(cardOnlyInvoicePaymentSettings()).toEqual({ payment_method_types: ["card"] });
	});

	it("hands out a fresh array each time, so one caller's mutation cannot reach another's params", () => {
		const a = cardOnlyPaymentMethodTypes();
		a.push("card");
		expect(cardOnlyPaymentMethodTypes()).toEqual(["card"]);
	});
});

describe("the client half: the Payment Element draws card fields only", () => {
	it("switches every wallet off, Link included", () => {
		expect(CARD_PAYMENT_ELEMENT_OPTIONS.wallets).toEqual({ applePay: "never", googlePay: "never", link: "never" });
	});
});

describe("confirmCardPayment", () => {
	it("confirms with redirect: if_required and the return URL, so 3-D Secure runs inline", async () => {
		const { stripe, confirmPayment } = stripeAnswering({ paymentIntent: { id: "pi_1", status: "succeeded" } });
		const result = await confirmCardPayment(stripe, elements, { returnUrl: "https://x.test/checkout/return?next=%2F" });
		expect(result).toEqual({ ok: true, paymentIntentId: "pi_1" });
		expect(confirmPayment).toHaveBeenCalledWith({
			elements,
			redirect: "if_required",
			confirmParams: { return_url: "https://x.test/checkout/return?next=%2F" },
		});
	});

	it("sends the cardholder details the form collected itself", async () => {
		const { stripe, confirmPayment } = stripeAnswering({ paymentIntent: { id: "pi_1", status: "succeeded" } });
		const billingDetails = {
			name: "Acme",
			address: { line1: "1 Main", line2: "", city: "Sofia", state: "", postal_code: "1000", country: "BG" },
		};
		await confirmCardPayment(stripe, elements, { returnUrl: "https://x.test/r", billingDetails });
		expect(confirmPayment.mock.calls[0]?.[0]).toMatchObject({
			confirmParams: { payment_method_data: { billing_details: billingDetails } },
		});
	});

	it("passes Stripe's own sentence on for a declined card", async () => {
		const { stripe } = stripeAnswering({ error: { message: "Your card was declined." } });
		await expect(confirmCardPayment(stripe, elements, { returnUrl: "https://x.test/r" })).resolves.toEqual({
			ok: false,
			message: "Your card was declined.",
		});
	});

	it("an answer with no error and no payment is not a payment", async () => {
		const { stripe } = stripeAnswering({ paymentIntent: { id: "pi_1", status: "requires_payment_method" } });
		await expect(confirmCardPayment(stripe, elements, { returnUrl: "https://x.test/r" })).resolves.toEqual({
			ok: false,
			message: CARD_NOT_CHARGED_MESSAGE,
		});
	});

	it("a payment still settling lets the purchase move on (the webhook finishes it)", async () => {
		const { stripe } = stripeAnswering({ paymentIntent: { id: "pi_2", status: "processing" } });
		await expect(confirmCardPayment(stripe, elements, { returnUrl: "https://x.test/r" })).resolves.toEqual({
			ok: true,
			paymentIntentId: "pi_2",
		});
	});
});

describe("isSettledOrSettling", () => {
	it.each([
		["succeeded", true],
		["processing", true],
		["requires_capture", true],
		["requires_action", false],
		["requires_payment_method", false],
		["canceled", false],
		[undefined, false],
	] as const)("%s → %s", (status, expected) => {
		expect(isSettledOrSettling(status)).toBe(expected);
	});
});
