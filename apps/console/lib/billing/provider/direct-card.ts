// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The switch for DIRECT card checkout — Stripe taking a card payment for a sale where Alethia Labs is
// the seller (Stripe-direct under Наредба Н-18, S0). FAILS CLOSED.
//
// A Bulgarian e-shop that takes card payments must be registered with the NRA (Наредба Н-18, Прил.
// 33) before the first live sale, and the registration number belongs on the order record. So a live
// direct card checkout needs BOTH, stated explicitly by the deploy:
//
//   STRIPE_CARD_CHECKOUT=1        the operator's decision to take direct card payments (exactly "1");
//   NRA_ESHOP_NUMBER=<number>     the e-shop's NRA registration number (non-blank).
//
// Anything else — unset, blank, "true", a number with no switch, a switch with no number — refuses.
//
// ONE waiver: a Stripe TEST-mode key (`sk_test_…` / `rk_test_…`, read through `stripeSecretKey`, the
// same accessor the Stripe client is built from). A test-mode account cannot charge a card, so no sale
// happens and there is nothing for the NRA rule to cover; the release gate drives the real embedded
// checkout in test mode and must keep doing so. A live key — or no key, or a key of any other shape —
// gets no waiver.
//
// Deliberately free of database, provider and select.ts imports: billing.ts and checkout.ts call it
// before anything else, and a test that mocks either seam keeps this check real.

import { stripeSecretKey } from "@/lib/billing/stripe-key";

type Env = Readonly<Record<string, string | undefined>>;

/** The environment variable that switches direct card checkout on (exactly "1"). */
export const STRIPE_CARD_CHECKOUT_ENV = "STRIPE_CARD_CHECKOUT";

/** The environment variable holding the NRA e-shop registration number (Наредба Н-18). */
export const NRA_ESHOP_NUMBER_ENV = "NRA_ESHOP_NUMBER";

/**
 * Why direct card checkout is refused — a closed set, carried as the refusal's `code`.
 *
 *  - `card_checkout_disabled` — `STRIPE_CARD_CHECKOUT` is not exactly "1".
 *  - `nra_eshop_number_missing` — the switch is on but `NRA_ESHOP_NUMBER` is unset or blank.
 */
export type DirectCardCheckoutRefusal = "card_checkout_disabled" | "nra_eshop_number_missing";

/** Every refusal reason, for a client's type guard and for tests. */
export const DIRECT_CARD_CHECKOUT_REFUSALS: readonly DirectCardCheckoutRefusal[] = [
	"card_checkout_disabled",
	"nra_eshop_number_missing",
];

/** The one sentence a customer sees for every refusal: it names no setting and no internal reason. */
export const DIRECT_CARD_CHECKOUT_REFUSED_MESSAGE =
	"Card payments are not available on this deployment yet. Hobby stays free, with no time limit. " +
	"Contact sales@alethialabs.io and we will tell you when paid plans open.";

/**
 * Whether direct card checkout may run, and on what basis.
 *
 *  - `configured` — the switch is on and the NRA e-shop number is set; `nraEshopNumber` is it, trimmed.
 *  - `test_mode` — a Stripe test-mode key, which cannot move money (see the header).
 */
export type DirectCardCheckoutStatus =
	| { readonly enabled: true; readonly basis: "configured"; readonly nraEshopNumber: string }
	| { readonly enabled: true; readonly basis: "test_mode" }
	| { readonly enabled: false; readonly reason: DirectCardCheckoutRefusal };

/** Whether the configured Stripe key is a TEST-mode key (secret or restricted). */
function isStripeTestModeKey(env: Env): boolean {
	const key = stripeSecretKey(env);
	return key.startsWith("sk_test_") || key.startsWith("rk_test_");
}

/**
 * The direct card checkout status for this environment — see the header for the rule. Read from
 * `process.env` at call time, so a deploy's change takes effect without a rebuild and a test can flip
 * it between calls.
 */
export function directCardCheckoutStatus(env: Env = process.env): DirectCardCheckoutStatus {
	const switchedOn = env[STRIPE_CARD_CHECKOUT_ENV]?.trim() === "1";
	const nraEshopNumber = env[NRA_ESHOP_NUMBER_ENV]?.trim() ?? "";
	if (switchedOn && nraEshopNumber !== "") {
		return { enabled: true, basis: "configured", nraEshopNumber };
	}
	if (isStripeTestModeKey(env)) return { enabled: true, basis: "test_mode" };
	return { enabled: false, reason: switchedOn ? "nra_eshop_number_missing" : "card_checkout_disabled" };
}

/** Whether direct (Stripe, Alethia-as-seller) card checkout may run on this deployment. Fails closed. */
export function directCardCheckoutEnabled(env: Env = process.env): boolean {
	return directCardCheckoutStatus(env).enabled;
}

/** The refusal raised when direct card checkout is off: a user-safe message and a closed-set reason. */
export class DirectCardCheckoutRefusedError extends Error {
	readonly reason: DirectCardCheckoutRefusal;

	/** Builds the refusal for `reason`; the message is always {@link DIRECT_CARD_CHECKOUT_REFUSED_MESSAGE}. */
	constructor(reason: DirectCardCheckoutRefusal) {
		super(DIRECT_CARD_CHECKOUT_REFUSED_MESSAGE);
		this.name = "DirectCardCheckoutRefusedError";
		this.reason = reason;
	}
}

/**
 * Throws {@link DirectCardCheckoutRefusedError} unless direct card checkout may run. Every entry point
 * that starts a Stripe card payment for a new sale calls it before any Stripe call.
 */
export function assertDirectCardCheckoutEnabled(env: Env = process.env): void {
	const status = directCardCheckoutStatus(env);
	if (!status.enabled) throw new DirectCardCheckoutRefusedError(status.reason);
}

/** Whether `code` is one of the direct card checkout refusal reasons — for a client branching on a refusal. */
export function isDirectCardCheckoutRefusal(code: string | undefined): code is DirectCardCheckoutRefusal {
	return DIRECT_CARD_CHECKOUT_REFUSALS.some((r) => r === code);
}
