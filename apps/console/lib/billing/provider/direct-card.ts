// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The switch for DIRECT card checkout — Stripe taking a card payment for a sale where Alethia Labs is
// the seller (Stripe-direct under Наредба Н-18, S0). FAILS CLOSED.
//
// A Bulgarian e-shop that takes card payments must be registered with the NRA (Наредба Н-18, Прил.
// 33) before the first live sale, and the registration number belongs on the order record. As the
// seller, Alethia also owes the VAT on every such sale, and Stripe Tax is what computes it on the
// invoice (stripe-tax.ts) — a live direct sale with Stripe Tax off would invoice with no VAT at all. So
// a live direct card checkout needs ALL THREE, stated explicitly by the deploy:
//
//   STRIPE_CARD_CHECKOUT=1        the operator's decision to take direct card payments (exactly "1");
//   NRA_ESHOP_NUMBER=<number>     the e-shop's NRA registration number (non-blank, ≤10 letters/digits/-);
//   STRIPE_TAX_ENABLED=true       Stripe Tax on (exactly "true", the reading `isStripeTaxEnabled` has).
//
// Anything else — unset, blank, "true" for the switch, a number with no switch, a switch with no
// number, both with Stripe Tax off — refuses.
//
// AND THE SALE-START DAY MUST HAVE COME. Even with all three set, a live sale is refused before the
// first sale day, a calendar day in Europe/Sofia: `DIRECT_SALE_OPENS_ON` (YYYY-MM-DD) when the deploy
// sets it, else `DEFAULT_DIRECT_SALE_OPENS_ON` (2027-01-02). It is the ONE value that says when sales
// start: moving it is a vault edit and a redeploy, not a code change. A value that is not a real
// calendar day refuses every live sale rather than falling back to the default, so a typo cannot open
// the checkout early. So the three keys may sit in the vault ahead of time and the checkout opens at
// 00:00 Sofia on that day by itself, without anyone touching anything; seller-vat.ts reads this same
// status, so the registered-seller answers flip at the same instant.
//
// AND THE NUMBER MUST BE THE PUBLISHED ONE. The same number is printed in two places that two different
// things read: the фактура's чл. 52о block reads this deploy's NRA_ESHOP_NUMBER (`nraEshopNumber`), and
// the imprint reads `LEGAL_ENTITY.eShopRegistrationNumber` (@repo/legal, rendered by the console and by
// the web repo's site, which has no access to this environment). A live sale is refused unless the two
// are equal, so the imprint can never lack, or show a different, number from the one on the documents.
// While the package still says `null` (the NRA has not issued it), no live sale can run.
//
// ONE waiver: a Stripe TEST-mode key (`sk_test_…` / `rk_test_…`, judged by `isStripeTestModeKey`, which
// reads the same accessor the Stripe client is built from, and which the paid-conversion gate's
// Stripe-direct test waiver, `stripeTestModeSaleOpen`, asks too — one reading of "a key that moves no
// money"). A test-mode account cannot charge a card, so no sale
// happens and there is nothing for the NRA rule to cover; the release gate drives the real embedded
// checkout in test mode and must keep doing so. A live key — or no key, or a key of any other shape —
// gets no waiver.
//
// Deliberately free of database, provider, config.ts and select.ts imports (Stripe Tax is read through
// stripe-tax-switch.ts, the module config.ts's `isStripeTaxEnabled` reads through too): billing.ts,
// checkout.ts and the paid-conversion gate call it before anything else, and a test that mocks one of
// those seams keeps this check real.

import { LEGAL_ENTITY } from "@repo/legal/entity";
import { isStripeTestModeKey } from "@/lib/billing/stripe-key";
import { stripeTaxEnabled } from "@/lib/billing/stripe-tax-switch";
import { sentence } from "@/i18n/sentences";

type Env = Readonly<Record<string, string | undefined>>;

/** The environment variable that switches direct card checkout on (exactly "1"). */
export const STRIPE_CARD_CHECKOUT_ENV = "STRIPE_CARD_CHECKOUT";

/** The environment variable holding the NRA e-shop registration number (Наредба Н-18). */
export const NRA_ESHOP_NUMBER_ENV = "NRA_ESHOP_NUMBER";

/** The environment variable that moves the first sale day (YYYY-MM-DD, a calendar day in Europe/Sofia). */
export const DIRECT_SALE_OPENS_ON_ENV = "DIRECT_SALE_OPENS_ON";

/**
 * The first Sofia calendar day a LIVE direct sale may happen on when the deploy does not set
 * `DIRECT_SALE_OPENS_ON` (founder ruling: no paid sale in 2026, checkout opens 2 Jan 2027).
 */
export const DEFAULT_DIRECT_SALE_OPENS_ON = "2027-01-02";

/**
 * Why direct card checkout is refused — a closed set, carried as the refusal's `code`.
 *
 *  - `card_checkout_disabled` — `STRIPE_CARD_CHECKOUT` is not exactly "1".
 *  - `nra_eshop_number_missing` — the switch is on but `NRA_ESHOP_NUMBER` is unset, blank or malformed.
 *  - `nra_eshop_number_unpublished` — the switch and a well-formed number are set, but the number is not
 *    the one the imprint publishes (`LEGAL_ENTITY.eShopRegistrationNumber`), or none is published yet.
 *  - `stripe_tax_disabled` — the switch and the number are set but `STRIPE_TAX_ENABLED` is not "true".
 *  - `sale_not_started` — everything above is set, but today's Sofia calendar day is before the first
 *    sale day (`directSaleOpensOn`), or `DIRECT_SALE_OPENS_ON` is set to something that is not a day.
 */
export type DirectCardCheckoutRefusal =
	| "card_checkout_disabled"
	| "nra_eshop_number_missing"
	| "nra_eshop_number_unpublished"
	| "stripe_tax_disabled"
	| "sale_not_started";

/** Every refusal reason, for a client's type guard and for tests. */
export const DIRECT_CARD_CHECKOUT_REFUSALS: readonly DirectCardCheckoutRefusal[] = [
	"card_checkout_disabled",
	"nra_eshop_number_missing",
	"nra_eshop_number_unpublished",
	"stripe_tax_disabled",
	"sale_not_started",
];

/** The one sentence a customer sees for every refusal: it names no setting and no internal reason. */
export const DIRECT_CARD_CHECKOUT_REFUSED_MESSAGE = sentence("cardCheckoutUnavailable");

/**
 * Whether direct card checkout may run, and on what basis.
 *
 *  - `configured` — the switch is on, the NRA e-shop number is set and Stripe Tax is on — a LIVE direct
 *    sale may run; `nraEshopNumber` is the number, trimmed.
 *  - `test_mode` — a Stripe test-mode key, which cannot move money (see the header).
 */
export type DirectCardCheckoutStatus =
	| { readonly enabled: true; readonly basis: "configured"; readonly nraEshopNumber: string }
	| { readonly enabled: true; readonly basis: "test_mode" }
	| { readonly enabled: false; readonly reason: DirectCardCheckoutRefusal };

/**
 * The NRA e-shop number's shape as far as it is known: at most 10 letters, digits or hyphens (`e_shop_n`
 * in the Прил. 38 XSD). A value of any other shape is treated as not configured.
 */
const NRA_ESHOP_NUMBER_SHAPE = /^[0-9A-Za-z-]{1,10}$/;

/**
 * THE one reading of the NRA e-shop registration number (`NRA_ESHOP_NUMBER`), trimmed; null when unset,
 * blank or not of the number's shape. The switch below and the фактура's чл. 52о block
 * (factura/snapshot.ts `eshopNumber`) both read it here, so a number that let a sale run is always one
 * the фактура can print: a malformed one refuses the checkout up front instead of the document after
 * the card was charged.
 */
export function nraEshopNumber(env: Env = process.env): string | null {
	const number = env[NRA_ESHOP_NUMBER_ENV]?.trim() ?? "";
	return NRA_ESHOP_NUMBER_SHAPE.test(number) ? number : null;
}

/**
 * The e-shop number the imprint publishes, trimmed, or null while none is. The value arrives as a
 * `string | null` parameter (defaulting to the package's) because the package's field is the literal
 * `null` until the NRA issues the number, and a local typed from it would narrow to `null`.
 */
function publishedEshopNumber(published: string | null = LEGAL_ENTITY.eShopRegistrationNumber): string | null {
	const trimmed = published?.trim() ?? "";
	return trimmed === "" ? null : trimmed;
}

const CALENDAR_DAY_SHAPE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Whether `value` is a real calendar day written YYYY-MM-DD (so 2027-02-30 is not). */
function isCalendarDay(value: string): boolean {
	const match = CALENDAR_DAY_SHAPE.exec(value);
	if (match === null) return false;
	const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
	return date.toISOString().slice(0, 10) === value;
}

/**
 * THE first Sofia calendar day a LIVE direct sale may happen on, YYYY-MM-DD: `DIRECT_SALE_OPENS_ON`
 * trimmed, or {@link DEFAULT_DIRECT_SALE_OPENS_ON} when it is unset or blank. Null when it is set to
 * anything that is not a real calendar day — the caller then refuses every live sale (fails closed).
 */
export function directSaleOpensOn(env: Env = process.env): string | null {
	const value = env[DIRECT_SALE_OPENS_ON_ENV]?.trim() ?? "";
	if (value === "") return DEFAULT_DIRECT_SALE_OPENS_ON;
	return isCalendarDay(value) ? value : null;
}

/** The calendar day of `now` in Europe/Sofia, YYYY-MM-DD. */
function sofiaCalendarDay(now: Date): string {
	return new Intl.DateTimeFormat("en-CA", {
		timeZone: "Europe/Sofia",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(now);
}

/** Whether the first sale day has come on `now`'s Sofia calendar day; false for an unreadable day. */
export function directSaleStarted(env: Env = process.env, now: Date = new Date()): boolean {
	const opensOn = directSaleOpensOn(env);
	return opensOn !== null && sofiaCalendarDay(now) >= opensOn;
}

/**
 * Why a LIVE direct sale may not run, or null when the switch, the published number and Stripe Tax are
 * all set and the first sale day has come.
 */
function configuredRefusal(
	env: Env,
	now: Date,
	switchedOn: boolean,
	number: string | null,
): DirectCardCheckoutRefusal | null {
	if (!switchedOn) return "card_checkout_disabled";
	if (number === null) return "nra_eshop_number_missing";
	if (number !== publishedEshopNumber()) return "nra_eshop_number_unpublished";
	if (!stripeTaxEnabled(env)) return "stripe_tax_disabled";
	if (!directSaleStarted(env, now)) return "sale_not_started";
	return null;
}

/**
 * The direct card checkout status for this environment — see the header for the rule: `configured`
 * needs the switch, the NRA e-shop number (equal to the published one), Stripe Tax AND the first sale
 * day to have come; failing that, a Stripe test-mode key is the one waiver (it moves no money, so the
 * date does not bind it); failing that, the FIRST missing piece of the live configuration is the
 * reason. Read from `process.env` and the clock at call time, so a deploy's change takes effect
 * without a rebuild, the checkout opens at Sofia midnight by itself, and a test can flip either.
 *
 * @param env the environment; `process.env` in production.
 * @param now the instant asked about; the server clock in production.
 */
export function directCardCheckoutStatus(env: Env = process.env, now: Date = new Date()): DirectCardCheckoutStatus {
	const switchedOn = env[STRIPE_CARD_CHECKOUT_ENV]?.trim() === "1";
	const number = nraEshopNumber(env);
	const refusal = configuredRefusal(env, now, switchedOn, number);
	if (refusal === null && number !== null) {
		return { enabled: true, basis: "configured", nraEshopNumber: number };
	}
	if (isStripeTestModeKey(env)) return { enabled: true, basis: "test_mode" };
	return { enabled: false, reason: refusal ?? "card_checkout_disabled" };
}

/**
 * Whether a LIVE direct sale is configured on this deployment — the `configured` basis only, never the
 * test-mode waiver. The paid-conversion gate opens the Stripe direct-sale cells on this, so a test key
 * alone (every sandbox env, every developer's `.env`) keeps measuring the product as it ships.
 */
export function directCardCheckoutConfigured(env: Env = process.env, now: Date = new Date()): boolean {
	const status = directCardCheckoutStatus(env, now);
	return status.enabled && status.basis === "configured";
}

/**
 * Whether direct (Stripe, Alethia-as-seller) card checkout may run on this deployment: the live
 * configuration (switch + NRA e-shop number + Stripe Tax, on or after the first sale day) or a Stripe
 * test-mode key. Fails closed.
 */
export function directCardCheckoutEnabled(env: Env = process.env, now: Date = new Date()): boolean {
	return directCardCheckoutStatus(env, now).enabled;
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
export function assertDirectCardCheckoutEnabled(env: Env = process.env, now: Date = new Date()): void {
	const status = directCardCheckoutStatus(env, now);
	if (!status.enabled) throw new DirectCardCheckoutRefusedError(status.reason);
}

/** Whether `code` is one of the direct card checkout refusal reasons — for a client branching on a refusal. */
export function isDirectCardCheckoutRefusal(code: string | undefined): code is DirectCardCheckoutRefusal {
	return DIRECT_CARD_CHECKOUT_REFUSALS.some((r) => r === code);
}
