// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// CARD ONLY AT LAUNCH (founder decision 2026-12-01: Alethia sells directly with Stripe from 1 Jan
// 2027). Both halves of that rule live here so they cannot drift apart:
//
//   SERVER  every object the Payment Element confirms names `payment_method_types: ["card"]`
//           explicitly — the three subscription mints (through `cardOnlySubscriptionPaymentSettings`)
//           and the credit-pack invoice (`cardOnlyInvoicePaymentSettings`). Left unset, Stripe offers
//           whatever the Dashboard's payment-method settings enable, so a toggle there would put Link,
//           SEPA Direct Debit or a redirect method in front of a buyer without a line of code changing.
//   CLIENT  the Payment Element is told not to draw a wallet (`CARD_PAYMENT_ELEMENT_OPTIONS`), and is
//           confirmed with `redirect: "if_required"` (`confirmCardPayment`), so 3-D Secure runs in
//           Stripe's modal on our page. The `return_url` is only used if the issuer forces a full-page
//           redirect; /checkout/return (lib/billing/checkout-return.ts) finishes the flow then.

import type {
	PaymentIntent,
	Stripe as StripeJs,
	StripeElements,
	StripePaymentElementOptions,
} from "@stripe/stripe-js";
import type Stripe from "stripe";

/** The one payment method type taken at launch. A fresh array each call: Stripe's params are mutable. */
export function cardOnlyPaymentMethodTypes(): ["card"] {
	return ["card"];
}

/**
 * `payment_settings` for a subscription mint the Payment Element confirms: the card is saved as the
 * subscription's default for renewals, and card is the only method its invoices accept.
 */
export function cardOnlySubscriptionPaymentSettings(): Stripe.SubscriptionCreateParams.PaymentSettings {
	return {
		save_default_payment_method: "on_subscription",
		payment_method_types: cardOnlyPaymentMethodTypes(),
	};
}

/** `payment_settings` for a one-time invoice the Payment Element confirms (the credit pack). */
export function cardOnlyInvoicePaymentSettings(): Stripe.InvoiceCreateParams.PaymentSettings {
	return { payment_method_types: cardOnlyPaymentMethodTypes() };
}

/**
 * The Payment Element's options on every purchase surface: card fields only. The intent already
 * allows nothing but `card`; the wallets are switched off here too because Apple Pay and Google Pay
 * are card payments Stripe would otherwise draw as buttons above the fields, and Link is not offered.
 */
export const CARD_PAYMENT_ELEMENT_OPTIONS: StripePaymentElementOptions = {
	layout: { type: "tabs", defaultCollapsed: false },
	wallets: { applePay: "never", googlePay: "never", link: "never" },
};

/** The cardholder details a form that collects them itself passes with the confirmation. */
interface CardBillingDetails {
	name: string;
	address: {
		line1: string;
		line2: string;
		city: string;
		state: string;
		postal_code: string;
		country: string;
	};
}

/** How a confirmation ended, as a purchase surface acts on it. */
type CardConfirmation =
	| { ok: true; paymentIntentId: string | null }
	| { ok: false; message: string };

/** The sentence for a confirmation Stripe failed without one of its own. */
export const CARD_NOT_CHARGED_MESSAGE = "Your card couldn't be charged. You have not been charged — try again.";

/**
 * A PaymentIntent status a purchase may move on from: paid, or paid and still settling. Anything
 * else after a confirmation that raised no error means the card was not taken.
 */
export function isSettledOrSettling(status: PaymentIntent.Status | undefined): boolean {
	return status === "succeeded" || status === "processing" || status === "requires_capture";
}

/**
 * Confirms the Payment Element's card against the intent its <Elements> was created with. 3-D Secure
 * runs inline (`redirect: "if_required"`); `returnUrl` is used only when the issuer insists on a
 * full-page redirect, and then this promise never settles — the page is leaving.
 */
export async function confirmCardPayment(
	stripe: StripeJs,
	elements: StripeElements,
	opts: { returnUrl: string; billingDetails?: CardBillingDetails },
): Promise<CardConfirmation> {
	const result = await stripe.confirmPayment({
		elements,
		redirect: "if_required",
		confirmParams: {
			return_url: opts.returnUrl,
			...(opts.billingDetails ? { payment_method_data: { billing_details: opts.billingDetails } } : {}),
		},
	});
	if (result.error) return { ok: false, message: result.error.message ?? CARD_NOT_CHARGED_MESSAGE };
	if (!isSettledOrSettling(result.paymentIntent?.status)) return { ok: false, message: CARD_NOT_CHARGED_MESSAGE };
	return { ok: true, paymentIntentId: result.paymentIntent?.id ?? null };
}
