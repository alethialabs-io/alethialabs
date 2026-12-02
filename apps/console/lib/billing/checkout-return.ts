// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The full-page 3-D Secure return. A card confirmation runs 3-D Secure in Stripe's modal on our page
// (`redirect: "if_required"`, lib/billing/card-checkout.ts), and almost always that is the end of it.
// An issuer can still insist on a full-page redirect; Stripe then sends the browser to the
// `return_url` with `payment_intent`, `payment_intent_client_secret` and `redirect_status` on it, and
// the purchase sheet that started the payment is gone. /checkout/return
// (app/(private)/checkout/return/page.tsx) finishes the flow: it asks Stripe what the PaymentIntent
// says — never `redirect_status` alone, which is only what the redirect claims — and offers the way
// back to the page the purchase started on.
//
// Nothing has to be WRITTEN there: every purchase is completed server-side by the webhook
// (`invoice.payment_succeeded` activates the plan or grants the credits), and a create-a-team
// purchase is held by its server-side setup record (lib/billing/pending-org-setup.ts), which the
// sheet resumes from wherever it is next opened.

import type { PaymentIntent } from "@stripe/stripe-js";

/** The console route Stripe returns a redirected card confirmation to. */
export const CHECKOUT_RETURN_PATH = "/checkout/return";

/**
 * `raw` when it is a path on THIS origin, else `/`. A `next` that could leave the origin — a scheme,
 * a protocol-relative `//host`, a backslash a browser normalises to one — would make the return page
 * an open redirect anyone could link to.
 */
export function safeNextPath(raw: string | null | undefined): string {
	if (!raw || !raw.startsWith("/")) return "/";
	if (raw.startsWith("//") || raw.includes("\\")) return "/";
	return raw;
}

/** The `return_url` for a card confirmation started on `nextPath` (path + query) at `origin`. */
export function checkoutReturnUrl(origin: string, nextPath: string): string {
	const params = new URLSearchParams({ next: safeNextPath(nextPath) });
	return `${origin}${CHECKOUT_RETURN_PATH}?${params.toString()}`;
}

/** The `return_url` for a confirmation started on the page the browser is on now. Browser only. */
export function currentCheckoutReturnUrl(): string {
	return checkoutReturnUrl(window.location.origin, `${window.location.pathname}${window.location.search}`);
}

/** What the return URL carries: Stripe's client secret to look the payment up by, and where to go back. */
type PaymentReturn = { kind: "none"; next: string } | { kind: "returned"; clientSecret: string; next: string };

/** Reads Stripe's return parameters and our `next` off a query string. */
export function readPaymentReturn(search: string): PaymentReturn {
	const params = new URLSearchParams(search);
	const next = safeNextPath(params.get("next"));
	const clientSecret = params.get("payment_intent_client_secret");
	if (!clientSecret) return { kind: "none", next };
	return { kind: "returned", clientSecret, next };
}

/** What the person is told: the payment went through, is still settling, or did not. */
export type PaymentOutcome = "succeeded" | "processing" | "failed";

/**
 * The outcome of the PaymentIntent's status as Stripe reports it. An unknown or missing status is a
 * failure: the one thing a person must not be told is that they paid when they did not.
 */
export function paymentOutcomeOf(status: PaymentIntent.Status | null | undefined): PaymentOutcome {
	if (status === "succeeded") return "succeeded";
	if (status === "processing" || status === "requires_capture") return "processing";
	return "failed";
}

/** The sentence and the button for each outcome. */
export const PAYMENT_RETURN_COPY: Record<PaymentOutcome, { message: string; action: string }> = {
	succeeded: {
		message: "Payment confirmed. Your purchase is being applied to your account — it can take a few seconds.",
		action: "Continue",
	},
	processing: {
		message: "Your bank is still confirming the payment. Your purchase is applied as soon as it does; you can leave this page.",
		action: "Continue",
	},
	failed: {
		message: "Your bank didn't confirm the payment, so you have not been charged. Go back and try again, or use another card.",
		action: "Go back",
	},
};
