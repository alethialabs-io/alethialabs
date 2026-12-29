// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Billing currency resolution, on the server. EU/EEA customers are billed in EUR, everyone else in
// USD, decided from the DECLARED billing country (lib/billing/sale-currency.ts). The request's
// Cloudflare CF-IPCountry header is only the fallback before a country is declared. The buyer does
// not choose: there is no checkout override. Server-only.

import "server-only";

import { asSupportedCurrency, resolveCurrency, type SupportedCurrency } from "@repo/plan-catalog";
import { headers } from "next/headers";
import { isStripeConfigured } from "@/lib/billing/config";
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
 * The currency of the organization's live Stripe subscription (the plan's, else the AI one's), or
 * null when it has none or Stripe cannot be read. Stripe locked it at creation; a new sale on the
 * same customer has to be in it.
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
		} catch {
			// Unreadable (deleted upstream): it binds nothing we can name; the next fact decides.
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
