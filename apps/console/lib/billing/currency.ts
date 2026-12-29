// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Billing currency resolution, on the server. Customers in the EU, the EEA, Andorra, Monaco, San Marino
// and Vatican City are billed in EUR (`EUR_BILLING_COUNTRIES`), everyone else in USD, decided from the DECLARED billing country (lib/billing/sale-currency.ts). The request's
// Cloudflare CF-IPCountry header is only the fallback before a country is declared. The buyer does
// not choose: there is no checkout override. Server-only.

import "server-only";

import { asSupportedCurrency, resolveCurrency, type SupportedCurrency } from "@repo/plan-catalog";
import { headers } from "next/headers";
import { sentence } from "@/i18n/sentences";
import { ActionRefusal } from "@/lib/actions/result";
import { isStripeConfigured } from "@/lib/billing/config";
import { isResourceMissing } from "@/lib/billing/payment-holds/observe";
import { saleCurrency } from "@/lib/billing/sale-currency";
import { readSubscription } from "@/lib/billing/subscription-cache";
import type { OrganizationBilling } from "@/lib/db/schema";

/**
 * The currency the current request's country resolves to, from Cloudflare's `CF-IPCountry` geo
 * header (USD when absent/unresolvable). Only a fallback: a declared billing country wins.
 */
export async function currencyFromRequest(): Promise<SupportedCurrency> {
	try {
		const country = (await headers()).get("cf-ipcountry");
		return resolveCurrency(country);
	} catch {
		return "usd";
	}
}

/** Statuses of a subscription whose currency still binds the customer. */
const LIVE_STATUSES: ReadonlySet<string> = new Set(["active", "trialing", "past_due"]);

/** The billing-row fields the currency lock reads. */
export type CurrencyLockRow = Pick<
	OrganizationBilling,
	| "status"
	| "stripeSubscriptionId"
	| "stripeSubscriptionEventAt"
	| "aiSubscriptionStatus"
	| "aiStripeSubscriptionId"
	| "aiStripeSubscriptionEventAt"
>;

/**
 * Thrown when a live subscription's currency could not be read from Stripe for a reason other than
 * the subscription not existing (an outage, a rate limit, a timeout). A charge path must not guess
 * the currency then: it refuses, and the buyer is told to try again. The message is safe to show.
 */
export class CurrencyLockUnreadableError extends ActionRefusal {
	/** `readError` is Stripe's failure, kept for the log; the message is the buyer's sentence. */
	constructor(readonly readError: unknown) {
		super("conflict", sentence("currencyUnconfirmed"));
		this.name = "CurrencyLockUnreadableError";
	}
}

/**
 * The currency of the organization's live Stripe subscription (the plan's, else the AI one's), or
 * null when it has none. Stripe locked it at creation, and Stripe refuses a second live subscription
 * on the same customer in another currency; we also keep one-off charges (credit packs) in it, so the
 * organization's billing stays in one currency.
 *
 * A subscription Stripe says does not exist (`resource_missing`) binds nothing and is skipped. Any
 * other read failure throws {@link CurrencyLockUnreadableError}: the caller cannot know the lock, so a
 * charge path refuses rather than pick a currency that might differ from it. A display path uses
 * {@link displaySaleCurrency}, which falls back instead.
 */
export async function lockedCurrency(row: CurrencyLockRow | null | undefined): Promise<SupportedCurrency | null> {
	if (!row || !isStripeConfigured()) return null;
	const live: [string | null, Date | null][] = [];
	if (row.stripeSubscriptionId && LIVE_STATUSES.has(row.status)) {
		live.push([row.stripeSubscriptionId, row.stripeSubscriptionEventAt]);
	}
	if (row.aiStripeSubscriptionId && LIVE_STATUSES.has(row.aiSubscriptionStatus)) {
		live.push([row.aiStripeSubscriptionId, row.aiStripeSubscriptionEventAt]);
	}
	for (const [id, eventAt] of live) {
		if (!id) continue;
		try {
			const sub = await readSubscription(id, eventAt);
			const currency = asSupportedCurrency(sub.currency.toLowerCase());
			if (currency) return currency;
		} catch (err) {
			// Deleted upstream: it binds nothing; the next fact decides. Anything else is unknown.
			if (!isResourceMissing(err)) throw new CurrencyLockUnreadableError(err);
		}
	}
	return null;
}

/**
 * The currency this organization is sold to and billed in: a live subscription's, else its
 * declared billing country's, else (before a country is declared) the request's. `billingCountry`
 * is the declaration the caller holds — the order being prepared, or the billing row's.
 */
export async function orgSaleCurrency(
	row: CurrencyLockRow | null | undefined,
	billingCountry: string | null | undefined,
): Promise<SupportedCurrency> {
	const locked = await lockedCurrency(row);
	if (locked) return locked;
	return saleCurrency({ billingCountry, requestCurrency: await currencyFromRequest() });
}

/**
 * {@link orgSaleCurrency} for a page that only SHOWS a price or an estimate (the purchase sheets'
 * first answer, the Usage overage, a welcome email): when Stripe cannot be read, the lock is left out
 * and the declared country, else the request's, decides. Never used to create a charge.
 */
export async function displaySaleCurrency(
	row: CurrencyLockRow | null | undefined,
	billingCountry: string | null | undefined,
): Promise<SupportedCurrency> {
	try {
		return await orgSaleCurrency(row, billingCountry);
	} catch (err) {
		if (!(err instanceof CurrencyLockUnreadableError)) throw err;
		return saleCurrency({ billingCountry, requestCurrency: await currencyFromRequest() });
	}
}
