// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one reading of STRIPE_TAX_ENABLED. Its own module, with no imports, so the two consumers that
// must agree — `config.ts`'s `isStripeTaxEnabled()` (which every Stripe tax param in stripe-tax.ts asks)
// and the direct card checkout switch (provider/direct-card.ts, which refuses a live direct sale while
// tax is off) — share it without direct-card.ts importing config.ts and, through it, the provider
// adapters. Mirrors stripe-key.ts. Server-only.

/** The environment variable that switches Stripe Tax on (exactly "true"). */
export const STRIPE_TAX_ENABLED_ENV = "STRIPE_TAX_ENABLED";

/**
 * Whether Stripe Tax is switched on: `STRIPE_TAX_ENABLED` is exactly "true" (no trimming, no other
 * spelling — the reading `isStripeTaxEnabled` has always had). Read at call time.
 */
export function stripeTaxEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
	return env[STRIPE_TAX_ENABLED_ENV] === "true";
}
