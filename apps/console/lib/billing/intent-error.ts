// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import enCheckout from "@/i18n/messages/en/checkout.json";
import type { ActionError } from "@/lib/actions/result";

// The English sentence is the catalogue's (`checkout.intentError.fallback`, i18n/messages/en/checkout.json):
// a sheet passes its own, in the interface language, and a caller with none gets English. (What a
// sheet says when the Paddle overlay closes unpaid is `checkout.intentError.checkoutClosed`.)

const BILLING_INTENT_FALLBACK = enCheckout.intentError.fallback;

/**
 * Returns a stable customer-facing sentence for an unexpected billing-intent rejection: `fallback`,
 * the sheet's `checkout.intentError.fallback` in its language, or the English one.
 */
export function billingIntentErrorMessage(error: unknown, fallback: string = BILLING_INTENT_FALLBACK): string {
	console.error("[billing] intent creation failed", error);
	return fallback;
}

/**
 * The customer-facing sentence for a refused `startCheckout`: the server's own sentence for a refusal
 * it raised on purpose (the gate, the order, a plan already held — already in the request's language,
 * lib/actions/define-action.ts), the generic one otherwise (`fallback`, as for
 * {@link billingIntentErrorMessage}).
 */
export function checkoutErrorMessage(error: ActionError, fallback?: string): string {
	switch (error.kind) {
		case "conflict":
		case "not-found":
		case "validation":
		case "forbidden":
		case "entitlement":
			return error.message;
		default:
			return billingIntentErrorMessage(error, fallback);
	}
}
