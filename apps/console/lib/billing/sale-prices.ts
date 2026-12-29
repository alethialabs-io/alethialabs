// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Stripe Price a NEW sale uses, found by its sell-now lookup key (lib/billing/price-keys.ts).
//
// `stripe:setup` moves a line's sell-now key to a new Price when the line's terms change, so asking
// Stripe for the Price holding the key is what puts every new buyer on the current terms without an env
// change. The `STRIPE_PRICE_*` ids (lib/billing/config.ts) are the FALLBACK: they answer when a key is
// held by no active Price, when the Price holding it is tagged for another line, and when Stripe cannot
// be asked. Subscriptions that exist are never re-priced here: this only chooses what a new checkout,
// a new subscription or a plan change sells.
//
// Server-only: it calls Stripe with the account's secret key. Never import it from a client component.

import {
	type PaidAiTier,
	type PaidPlan,
	aiPriceIdForTier,
	meterPriceIdForPlan,
	priceIdForPlan,
} from "@/lib/billing/config";
import { PRICE_LINE_METADATA_KEY, PRICE_LINES, type PriceLine } from "@/lib/billing/price-line";
import { priceLineOfPrice, readLookupKey, SELL_NOW_LOOKUP_KEYS } from "@/lib/billing/price-keys";
import { getStripe } from "@/lib/billing/stripe";
import { log } from "@/lib/observability/log";

/** How long a lookup's answer is reused before Stripe is asked again. */
export const SALE_PRICE_TTL_MS = 5 * 60_000;

/**
 * The most a lookup may wait for Stripe before the configured ids answer instead. It runs before the
 * purchase path's mint deadline is checked, never inside it, and it is short so a slow lookup does not
 * hold a buyer.
 */
export const SALE_PRICE_LOOKUP_TIMEOUT_MS = 5_000;

/** The flat line each paid plan sells by lookup key. Enterprise is priced per contract and has none. */
const PLAN_LINE: Readonly<Record<PaidPlan, PriceLine | null>> = { pro: "pro", enterprise: null };

/** The metered runner-minutes line each paid plan sells by lookup key. */
const PLAN_METER_LINE: Readonly<Record<PaidPlan, PriceLine | null>> = { pro: "runner_minutes", enterprise: null };

/** The id of the active Price holding each line's sell-now key, for the lines where one does. */
type SalePriceIds = Partial<Record<PriceLine, string>>;

let cached: { at: number; ids: SalePriceIds } | null = null;

/** Forgets the cached lookup, so the next sale asks Stripe again. For tests and after `stripe:setup`. */
export function forgetSalePrices(): void {
	cached = null;
}

/**
 * Asks Stripe for the active Prices holding the sell-now keys, in one call. A Price is used for a line
 * only when its key is that line's sell-now key AND the Price itself says the same line (its tag, or its
 * key when untagged), so a key placed by hand on another line's Price is not sold. A failed call throws;
 * only an answer is cached.
 */
async function lookUpSalePrices(now: number): Promise<SalePriceIds> {
	if (cached && now - cached.at < SALE_PRICE_TTL_MS) return cached.ids;
	const res = await getStripe().prices.list(
		{ lookup_keys: PRICE_LINES.map((line) => SELL_NOW_LOOKUP_KEYS[line]), active: true, limit: PRICE_LINES.length },
		{ timeout: SALE_PRICE_LOOKUP_TIMEOUT_MS, maxNetworkRetries: 0 },
	);
	const ids: SalePriceIds = {};
	for (const price of res.data) {
		const key = readLookupKey(price.lookup_key);
		if (!key?.sellNow) continue;
		if (priceLineOfPrice(price) !== key.line) {
			log.warn("[stripe] a sell-now lookup key is on a price tagged for another line; using the configured id", {
				price_id: price.id,
				lookup_key: price.lookup_key ?? "",
				tagged: price.metadata[PRICE_LINE_METADATA_KEY] ?? "",
			});
			continue;
		}
		ids[key.line] = price.id;
	}
	cached = { at: now, ids };
	return ids;
}

/**
 * The id of the active Price holding `line`'s sell-now key, or null when none does or Stripe could not be
 * asked (the caller then uses the configured id). Never throws.
 */
export async function salePriceIdForLine(line: PriceLine, now: number = Date.now()): Promise<string | null> {
	try {
		return (await lookUpSalePrices(now))[line] ?? null;
	} catch (err) {
		log.warn("[stripe] sell-now price lookup failed; using the configured price id", {
			line,
			error: err instanceof Error ? err.message : String(err),
		});
		return null;
	}
}

/**
 * The Price a new sale of `plan`'s flat line uses: the one holding the sell-now key, else the configured
 * `STRIPE_PRICE_*` id. Throws as `priceIdForPlan` does when neither names one.
 */
export async function salePriceIdForPlan(plan: PaidPlan): Promise<string> {
	const line = PLAN_LINE[plan];
	const byKey = line ? await salePriceIdForLine(line) : null;
	return byKey ?? priceIdForPlan(plan);
}

/** The metered runner-minutes Price a new sale of `plan` adds, by key, else the configured id, if any. */
export async function saleMeterPriceIdForPlan(plan: PaidPlan): Promise<string | undefined> {
	const line = PLAN_METER_LINE[plan];
	const byKey = line ? await salePriceIdForLine(line) : null;
	return byKey ?? meterPriceIdForPlan(plan);
}

/** The Price a new AI subscription of `tier` uses, by key, else the configured id. Throws when neither. */
export async function salePriceIdForAiTier(tier: PaidAiTier): Promise<string> {
	return (await salePriceIdForLine(tier)) ?? aiPriceIdForTier(tier);
}
