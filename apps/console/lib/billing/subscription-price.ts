// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What a plan subscription actually bills per unit, in the currency it actually bills in — the figure
// the Billing page's plan card shows (`billing.summary`'s `unitAmount`).
//
// THE BUG THIS EXISTS FOR (2026-12-01, Paddle sandbox): an org bought Pro through Paddle and was
// charged €15.00 net (+ €3.00 BG VAT); the plan card said "$20.00/mo · $20.00/seat". The summary
// never read the Paddle subscription at all — it fell through to the plan's price list and took
// `amounts[price.currency]`, the list's BASE currency (USD). The Stripe branch had the same hole one
// level down: a multi-currency price bills a EUR subscription from `currency_options.eur`, while the
// summary read the price's own `unit_amount`/`currency` — the USD base.
//
// The rule both providers now follow: the CURRENCY comes from the subscription (Stripe's
// `subscription.currency`; for Paddle, the currency its transactions are mirrored in — a Paddle
// subscription bills in one currency for life). The AMOUNT is that currency's, never another
// currency's figure relabelled. Every amount here is NET of tax: Stripe's prices are tax-exclusive
// (the ruling: prices are shown excluding VAT, tax is added at checkout) and Paddle's are the
// pre-tax subtotal it adds VAT to as merchant of record.

import { type Money, money } from "@repo/format";
import { asSupportedCurrency, planMeta, type SupportedCurrency } from "@repo/plan-catalog";
import type { LivePlanPrice } from "@/lib/billing/pricing";

/** The fields of a Stripe subscription this module reads (a `Stripe.Subscription` is one). */
export type StripeSubscriptionPriceView = {
	currency: string;
	items: {
		data: ReadonlyArray<{
			price: {
				unit_amount: number | null;
				currency: string;
				currency_options?: { readonly [currency: string]: { unit_amount: number | null } };
				recurring: { usage_type: string } | null;
			};
		}>;
	};
};

/**
 * The per-unit amount a Stripe subscription's flat (non-metered) item bills, in the SUBSCRIPTION's
 * currency. A price quotes its own `unit_amount` in its base currency and every other currency in
 * `currency_options` (which `readSubscription` expands), so a EUR subscription on a USD-based price
 * reads `currency_options.eur.unit_amount`. Null when the subscription has no flat item or the price
 * quotes nothing in the billed currency — the caller then looks the amount up in that currency, and
 * never shows the base currency's figure in its place.
 */
export function stripeSubscriptionUnitAmount(sub: StripeSubscriptionPriceView): Money | null {
	const flat = sub.items.data.find((i) => i.price.recurring?.usage_type !== "metered");
	if (!flat) return null;
	const billed = sub.currency.toLowerCase();
	const minor =
		flat.price.currency.toLowerCase() === billed
			? flat.price.unit_amount
			: flat.price.currency_options?.[billed]?.unit_amount;
	return typeof minor === "number" ? money(minor, billed) : null;
}

/** A mirrored Paddle transaction, as far as this module reads one. */
export interface PaddlePlanTransactionView {
	currency: string;
	subtotalMinor: number;
	origin: string | null;
	status: string;
}

/**
 * Transaction origins that bill one WHOLE period of the subscription: the checkout that created it
 * and each renewal. A proration (`subscription_update`) or a one-off charge (`subscription_charge`,
 * the overage sweeper's) bills a fraction or something else, so its subtotal is not the plan's price.
 */
const FULL_PERIOD_ORIGINS: ReadonlySet<string> = new Set(["web", "subscription_recurring"]);

/** Statuses of a transaction that actually billed (not a draft, not a voided checkout). */
const BILLED_STATUSES: ReadonlySet<string> = new Set(["billed", "paid", "completed", "past_due"]);

/**
 * The per-unit amount a Paddle plan subscription bills, from what the console already mirrors —
 * never a Paddle call on page render.
 *
 * `transactions` are the subscription's mirrored transactions, NEWEST FIRST. The currency is theirs
 * (a Paddle subscription bills in one currency for life, trial transactions included). The amount is,
 * in order:
 *   1. `price`'s figure in that currency — Paddle's own localised, pre-tax per-unit subtotal from its
 *      pricing preview, which is what the subscription's price resolves to in that currency;
 *   2. else the newest full-period transaction's subtotal divided by the seats it billed, when that
 *      divides into whole minor units (a mirrored transaction does not carry its quantity, so an
 *      amount that does not divide is not a price we can name);
 *   3. else null — the caller shows the plan's catalog label rather than a figure in a currency the
 *      subscription does not bill in.
 * With no mirrored transaction at all (the webhook has not landed yet) the currency is unknown and
 * this returns `undefined`: the caller keeps its price-list answer.
 */
export function paddleSubscriptionUnitAmount(
	transactions: readonly PaddlePlanTransactionView[],
	price: Pick<LivePlanPrice, "amounts"> | null,
	seats: number,
): Money | null | undefined {
	const newest = transactions[0];
	if (!newest) return undefined;
	const currency = newest.currency.toLowerCase();
	const code = asSupportedCurrency(currency);
	const listed = code && price ? price.amounts[code] : undefined;
	if (listed) return listed;
	const full = transactions.find(
		(t) =>
			FULL_PERIOD_ORIGINS.has(t.origin ?? "") &&
			BILLED_STATUSES.has(t.status) &&
			t.subtotalMinor > 0 &&
			t.currency.toLowerCase() === currency,
	);
	if (!full) return null;
	const quantity = Math.max(1, seats);
	return full.subtotalMinor % quantity === 0 ? money(full.subtotalMinor / quantity, currency) : null;
}

/**
 * The amount a price list quotes in `currency`, else in the list's base currency when no currency is
 * known. A KNOWN currency the list does not quote is null, not the base figure: showing $20 for a
 * subscription that bills in euros is the bug this module exists for.
 */
export function listedAmountIn(price: Pick<LivePlanPrice, "amounts" | "currency">, currency: string | null): Money | null {
	const code = currency === null ? price.currency : asSupportedCurrency(currency.toLowerCase());
	return code ? (price.amounts[code] ?? null) : null;
}

/**
 * The words that say a plan figure is net of tax (the ruling: prices are shown excluding VAT, and tax
 * is added at checkout). "VAT" for a euro figure, where it always is VAT; "tax" otherwise, which is
 * true of US sales tax and of the VAT a non-eurozone buyer pays on a dollar price alike.
 */
export function taxExcludedNote(currency: string): string {
	return currency.toLowerCase() === "eur" ? "excl. VAT" : "excl. tax";
}

/**
 * THE per-seat sale price of `plan` in `currency` — the ONE figure the Start Pro modal quotes and the
 * Billing plan card shows for an organization with no subscription of its own to read (a card-less
 * trial, a grant). The sale on now (Stripe's price for the sell-now key, read by `getPlanPrice`)
 * where it quotes this currency, else the catalog version on sale — the figure Stripe's prices are
 * created from (`planUnitAmountCents`). Null for a plan with no list price (Enterprise).
 *
 * A subscribed organization's card shows its subscription's own price instead: that is what Stripe
 * charges, and the purchase charged exactly the quote this function produced when it was made.
 */
export function saleSeatPrice(
	price: Pick<LivePlanPrice, "amounts">,
	plan: Parameters<typeof planMeta>[0],
	currency: SupportedCurrency,
): Money | null {
	const live = price.amounts[currency];
	if (live) return live;
	const listed = planMeta(plan).priceMonthly?.[currency];
	return listed == null ? null : money(listed, currency);
}
