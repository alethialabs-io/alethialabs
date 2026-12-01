// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which checkout SURFACE each payment rail renders — a PROTOTYPE switch (founder decision, 2026-12-10:
// Paddle merchant-of-record vs Stripe-direct). It never chooses the rail: `BILLING_PROVIDER` does that
// (lib/billing/provider/select.ts), and a sale goes where it always went. This only chooses how the
// sheet draws the rail it was given.
//
//   CHECKOUT_UI unset / blank           → today's behaviour on both rails (Paddle overlay, Stripe split card)
//   CHECKOUT_UI=paddle-inline           → Paddle's frame embedded in our sheet, our own order summary
//   CHECKOUT_UI=stripe-elements         → Stripe's Payment Element, themed from our tokens
//   CHECKOUT_UI=paddle-inline,stripe-elements
//                                       → both, so one sandbox env shows either by flipping BILLING_PROVIDER
//
// `paddle-overlay` and `stripe-split-card` name the defaults explicitly. An unknown token is ignored
// (that rail keeps its default) rather than refused: this is a presentation switch, and failing to the
// shipped surface is the safe direction. A server read only — the sheets receive the answer on
// `startCheckout` / `checkoutRail`, so there is no NEXT_PUBLIC_ twin to drift from it.

/** How the Paddle rail is drawn: Paddle's own overlay, or its frame inline in our sheet. */
export type PaddleCheckoutUi = "overlay" | "inline";

/** How the Stripe rail takes the card: our split card fields, or Stripe's Payment Element. */
export type StripeCheckoutUi = "split-card" | "payment-element";

/** The surface per rail. */
export interface CheckoutUi {
	paddle: PaddleCheckoutUi;
	stripe: StripeCheckoutUi;
}

/** Today's surfaces — what an unset `CHECKOUT_UI` means. */
export const DEFAULT_CHECKOUT_UI: CheckoutUi = { paddle: "overlay", stripe: "split-card" };

/** The environment variable this module reads. */
export const CHECKOUT_UI_ENV = "CHECKOUT_UI";

/**
 * Reads `CHECKOUT_UI` (a comma-separated list of tokens, case-insensitive) into the surface per rail.
 * Later tokens win for the same rail.
 */
export function parseCheckoutUi(raw: string | undefined): CheckoutUi {
	const ui: CheckoutUi = { ...DEFAULT_CHECKOUT_UI };
	for (const token of (raw ?? "").split(",")) {
		switch (token.trim().toLowerCase()) {
			case "paddle-inline":
				ui.paddle = "inline";
				break;
			case "paddle-overlay":
				ui.paddle = "overlay";
				break;
			case "stripe-elements":
				ui.stripe = "payment-element";
				break;
			case "stripe-split-card":
				ui.stripe = "split-card";
				break;
			default:
				break;
		}
	}
	return ui;
}

/** The instance's checkout surfaces, from `process.env` (server only). */
export function checkoutUi(env: Readonly<Record<string, string | undefined>> = process.env): CheckoutUi {
	return parseCheckoutUi(env[CHECKOUT_UI_ENV]);
}
