// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Stripe Prices a NEW sale uses, found by their sell-now lookup keys (lib/billing/price-keys.ts),
// and the binding between what a buyer was SHOWN and what the sale CHARGES.
//
// `stripe:setup` moves a line's sell-now key to a new Price when the line's terms change, so asking
// Stripe for the Price holding the key puts every new buyer on the current terms without an env change.
// A keyed Price is sold only when it matches the catalog exactly (lib/billing/sale-price-spec.ts): its
// line and catalog-version tags, its currency, interval and amounts. Anything else is not sold: the
// `STRIPE_PRICE_*` ids (lib/billing/config.ts) answer instead, and the operator is alerted. They also
// answer when no active Price holds a key and when Stripe cannot be asked.
//
// A purchase resolves its sale ONCE (`resolvePlanSale`, `resolveAiSale`) and passes that answer to every
// Stripe write it makes, so two reads in one purchase cannot disagree. The buyer's sheet sends back the
// quote it displayed (`LivePlanPrice.priceQuote`, lib/billing/pricing.ts); `bindQuote` refuses the purchase
// with `PriceChangedError` when it is not the quote of the sale about to be charged, and the sheet shows
// the new price for the buyer to review. A quote is only compared, never charged: the server charges
// its own resolution.
//
// Subscriptions that exist are never re-priced here.
//
// Server-only: it calls Stripe with the account's secret key. Never import it from a client component.

import { type QuoteBinding, SERVER_STARTED_SALE } from "@/lib/billing/server-started-sale";
import {
	type PaidAiTier,
	type PaidPlan,
	aiPriceIdForTier,
	meterPriceIdForPlan,
	priceIdForPlan,
} from "@/lib/billing/config";
import { sentence } from "@/i18n/sentences";
import { alertOperator } from "@/lib/billing/operator-alert";
import { PRICE_LINES, type PriceLine } from "@/lib/billing/price-line";
import { readLookupKey, SELL_NOW_LOOKUP_KEYS } from "@/lib/billing/price-keys";
import { saleMismatch, saleSpec } from "@/lib/billing/sale-price-spec";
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

/** A keyed Price that passed the catalog check: its id and the catalog version it is tagged with. */
interface KeyedSalePrice {
	readonly id: string;
	readonly version: string;
}

/** The keyed Price each line may be sold on, for the lines where one passed the check. */
type KeyedSalePrices = Partial<Record<PriceLine, KeyedSalePrice>>;

let cached: { at: number; prices: KeyedSalePrices } | null = null;

/** Forgets the cached lookup, so the next sale asks Stripe again. For tests and after `stripe:setup`. */
export function forgetSalePrices(): void {
	cached = null;
	alerted.clear();
}

/** Mismatches already reported in this process, so one bad Price pages the operator once. */
const alerted = new Set<string>();

/** Pages the operator about a keyed Price that is not sold, once per Price and reason. Never throws, never waits. */
function alertNotSold(line: PriceLine, priceId: string, reasons: string[]): void {
	const key = `${priceId}:${reasons.join(",")}`;
	log.warn("[stripe] a sell-now lookup key is on a price that does not match the catalog; using the configured id", {
		line,
		price_id: priceId,
		reasons: reasons.join("; "),
	});
	if (alerted.has(key)) return;
	alerted.add(key);
	void alertOperator({
		title: "Sell-now price does not match the catalog",
		subject: { type: "price", id: priceId },
		summary: `The Price holding the ${line} sell-now key is not sold (${reasons.join("; ")}). New sales use the configured price id until stripe:setup is re-run.`,
	});
}

/**
 * Asks Stripe for the active Prices holding the sell-now keys, in one call, and keeps those that match
 * the catalog (`saleMismatch`). A failed call throws; only an answer is cached.
 */
async function lookUpSalePrices(now: number): Promise<KeyedSalePrices> {
	if (cached && now - cached.at < SALE_PRICE_TTL_MS) return cached.prices;
	const res = await getStripe().prices.list(
		{
			lookup_keys: PRICE_LINES.map((line) => SELL_NOW_LOOKUP_KEYS[line]),
			active: true,
			limit: PRICE_LINES.length,
			expand: ["data.currency_options", "data.tiers"],
		},
		{ timeout: SALE_PRICE_LOOKUP_TIMEOUT_MS, maxNetworkRetries: 0 },
	);
	const prices: KeyedSalePrices = {};
	for (const price of res.data) {
		const key = readLookupKey(price.lookup_key);
		if (!key?.sellNow) continue;
		const spec = saleSpec(key.line);
		const reasons = saleMismatch(price, spec);
		if (reasons.length > 0) {
			alertNotSold(key.line, price.id, reasons);
			continue;
		}
		prices[key.line] = { id: price.id, version: spec.version };
	}
	cached = { at: now, prices };
	return prices;
}

/** The keyed Prices that may be sold now, or none when Stripe could not be asked. Never throws. */
async function keyedSalePrices(now: number): Promise<KeyedSalePrices> {
	try {
		return await lookUpSalePrices(now);
	} catch (err) {
		log.warn("[stripe] sell-now price lookup failed; using the configured price ids", {
			error: err instanceof Error ? err.message : String(err),
		});
		return {};
	}
}

/**
 * The Prices one sale of an organization plan charges: the seat (flat) Price and, when the plan sells
 * overage, the metered runner-minutes Price. Both come from ONE catalog version: `version` is that
 * version when both are keyed, and null when both are the configured ids.
 */
export interface PlanSale {
	readonly plan: PaidPlan;
	readonly seat: string;
	readonly meter: string | undefined;
	readonly version: string | null;
}

/** The Price one sale of an AI tier charges, and its catalog version (null for the configured id). */
export interface AiSale {
	readonly tier: PaidAiTier;
	readonly price: string;
	readonly version: string | null;
}

/**
 * A purchase refused before anything was charged, with the typed outcome the buyer's sheet acts on:
 * `priceChanged` (show the new price for review) or `saleUnavailable` (this sale cannot be made now).
 * `message` is the buyer's sentence key.
 */
export abstract class SaleRefusedError extends Error {
	abstract readonly outcome: "priceChanged" | "saleUnavailable";
}

/** The sentence a buyer sees when the sale's Prices are not sellable together (the operator is alerted). */
export const SALE_UNAVAILABLE = sentence("saleUnavailable");

/** Thrown when a sale's Prices would come from two catalog versions; the purchase is refused. */
export class SaleVersionMismatchError extends SaleRefusedError {
	readonly outcome = "saleUnavailable";
	/** The two Prices that disagree, for the log; the buyer sees {@link SALE_UNAVAILABLE}. */
	readonly prices: readonly [string, string];
	constructor(seat: string, meter: string) {
		super(SALE_UNAVAILABLE);
		this.name = "SaleVersionMismatchError";
		this.prices = [seat, meter];
	}
}

/**
 * The sale of `plan`, resolved once for a purchase. The seat and meter are taken by key only TOGETHER,
 * from one catalog version; when one of them has no sellable keyed Price, both use the configured ids
 * (which are configured as a pair), so a sale never mixes a keyed Price with a configured one. Throws as
 * `priceIdForPlan` does when no Price is configured, and `SaleVersionMismatchError` when two keyed
 * Prices disagree on their version.
 */
export async function resolvePlanSale(plan: PaidPlan, now: number = Date.now()): Promise<PlanSale> {
	const seatLine = PLAN_LINE[plan];
	const meterLine = PLAN_METER_LINE[plan];
	const keyed = seatLine ? await keyedSalePrices(now) : {};
	const seat = seatLine ? keyed[seatLine] : undefined;
	const meter = meterLine ? keyed[meterLine] : undefined;
	if (seat && (meter || !meterLine)) {
		if (meter && meter.version !== seat.version) {
			alertNotSold(meterLine ?? "runner_minutes", meter.id, [`catalog version ${meter.version} ≠ the seat's ${seat.version}`]);
			throw new SaleVersionMismatchError(seat.id, meter.id);
		}
		return { plan, seat: seat.id, meter: meter?.id, version: seat.version };
	}
	if (seat || meter) {
		log.warn("[stripe] only one of a plan's sell-now prices is sellable; using the configured pair", { plan });
	}
	return { plan, seat: priceIdForPlan(plan), meter: meterPriceIdForPlan(plan), version: null };
}

/** The sale of AI `tier`, resolved once for a purchase: its keyed Price, else the configured id. */
export async function resolveAiSale(tier: PaidAiTier, now: number = Date.now()): Promise<AiSale> {
	const keyed = (await keyedSalePrices(now))[tier];
	return keyed
		? { tier, price: keyed.id, version: keyed.version }
		: { tier, price: aiPriceIdForTier(tier), version: null };
}

/** The quote a sheet shows for a sale and sends back when the buyer pays: the Price ids it charges. */
export function saleQuote(sale: PlanSale | AiSale): string {
	return "price" in sale ? sale.price : [sale.seat, sale.meter].filter((id) => id !== undefined).join("+");
}

/** The sentence a buyer sees when the price changed between the sheet and the purchase. */
export const PRICE_CHANGED = sentence("priceChanged");

/** Thrown when the quote a buyer was shown is not the sale about to be charged. Nothing was charged. */
export class PriceChangedError extends SaleRefusedError {
	readonly outcome = "priceChanged";
	readonly code = "price_changed";
	constructor() {
		super(PRICE_CHANGED);
		this.name = "PriceChangedError";
	}
}

/**
 * Refuses the purchase unless `shown` is `sale`'s quote. A `null` quote (the catalog's fallback figure was
 * shown, not a Stripe Price) and a missing one are refused too: the sheet reloads the live price and the
 * buyer reviews it. Only {@link SERVER_STARTED_SALE} is not bound.
 */
export function bindQuote(shown: QuoteBinding | undefined, sale: PlanSale | AiSale): void {
	if (shown === SERVER_STARTED_SALE) return;
	if (typeof shown !== "string" || shown !== saleQuote(sale)) throw new PriceChangedError();
}
