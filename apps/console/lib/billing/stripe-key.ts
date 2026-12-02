// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one reading of STRIPE_SECRET_KEY. Its own module, with no imports, so the two consumers that
// must agree — `config.ts` (which builds the Stripe client's config) and `eligibility.ts` (the
// test-mode market seam) — share it without either depending on the other, and a test that mocks
// one of them cannot quietly give the other a different reading. Server-only.

/**
 * THE one reading of `STRIPE_SECRET_KEY`, trimmed; "" when unset or blank.
 *
 * Every consumer of the key asks this, so they cannot disagree about what it is (#5443). Before,
 * `testModeMarketOpen` trimmed the value and the Stripe client did not: a key carried with a
 * trailing newline — the shape a secret store or a `$(cat key)` export leaves behind — was judged
 * a TEST key by the market seam while the client was built from a different string. The seam's
 * safety argument is "the key that decides the waiver is the key that would move the money", and
 * that only holds while both read the same value.
 */
export function stripeSecretKey(
	env: Readonly<Record<string, string | undefined>> = process.env,
): string {
	return env.STRIPE_SECRET_KEY?.trim() ?? "";
}

/**
 * Whether the configured Stripe key is a TEST-mode key, secret (`sk_test_…`) or restricted
 * (`rk_test_…`). A test-mode account cannot charge a card. The direct-card switch's `test_mode` basis
 * (provider/direct-card.ts) and the Stripe-direct test deployment's market waiver
 * (`stripeTestModeSaleOpen` in eligibility.ts) both ask this, so the two that open a branch env's
 * checkout cannot disagree about which keys move no money. Any other shape (a live key, no key) is
 * false. (The release gate's flag waiver is narrower on purpose: secret test keys only.)
 */
export function isStripeTestModeKey(
	env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
	const key = stripeSecretKey(env);
	return key.startsWith("sk_test_") || key.startsWith("rk_test_");
}
