// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The full-page 3-D Secure return. A card confirmation runs 3-D Secure in Stripe's modal on our page
// (`redirect: "if_required"`, lib/billing/card-checkout.ts), and almost always that is the end of it.
// An issuer can still insist on a full-page redirect; Stripe then sends the browser to the
// `return_url` with `payment_intent`, `payment_intent_client_secret` and `redirect_status` on it, and
// the purchase sheet that started the payment is gone. /checkout/return
// (app/(private)/checkout/return/page.tsx) only forwards: to Settings › Billing of the organization the
// purchase was made on (the first segment of `next`, when the caller is a member of it), carrying
// Stripe's three parameters and `back`, the page the purchase started on. The billing page's notice
// (components/billing/checkout-outcome-notice.tsx) asks Stripe what the PaymentIntent says — never
// `redirect_status` alone, which is only what the redirect claims — and offers the way back.
//
// Nothing has to be WRITTEN there: every purchase is completed server-side by the webhook
// (`invoice.payment_succeeded` activates the plan or grants the credits), and a create-a-team
// purchase is held by its server-side setup record (lib/billing/pending-org-setup.ts), which the
// sheet resumes from wherever it is next opened — the `back` link is that place.

import type { PaymentIntent } from "@stripe/stripe-js";
import { safeNext } from "@/lib/auth/safe-next";

/** The console route Stripe returns a redirected card confirmation to. */
export const CHECKOUT_RETURN_PATH = "/checkout/return";

/**
 * `raw` when it is a path on THIS origin, else `/`. The one same-origin rule every `next` in the
 * console goes through (`safeNext`, lib/auth/safe-next.ts): no scheme, no `//host`, no backslash, and no
 * control character — a browser strips tab, CR and LF before it parses, so `/\t/host` would read as
 * `//host` — anything else would make a return an open redirect anyone could link to.
 */
export function safeNextPath(raw: string | null | undefined): string {
	return safeNext(raw) ?? "/";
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

/** What the billing page's address carries after a redirect: Stripe's client secret, and where to go back. */
type PaymentReturn = { kind: "none"; back: string | null } | { kind: "returned"; clientSecret: string; back: string | null };

/**
 * Reads Stripe's client secret and our `back` off the billing page's query string. `back` is null
 * when absent or when it would leave this origin.
 */
export function readPaymentReturn(search: string): PaymentReturn {
	const params = new URLSearchParams(search);
	const raw = params.get("back");
	const back = raw && safeNextPath(raw) === raw && raw !== "/" ? raw : null;
	const clientSecret = params.get("payment_intent_client_secret");
	if (!clientSecret) return { kind: "none", back };
	return { kind: "returned", clientSecret, back };
}

/**
 * The organization slug a return's `next` names — its first path segment — or null when `next` is
 * not a path on this origin or names no segment. The caller still checks the person is a member.
 */
export function orgSlugOfNext(next: string | null | undefined): string | null {
	const path = safeNextPath(next);
	const first = path.split(/[/?#]/)[1] ?? "";
	return /^[a-z0-9][a-z0-9-]{0,62}$/.test(first) ? first : null;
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
