// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What a Stripe Price must say to be SOLD for a line: the catalog's terms for the version on sale now
// (@repo/plan-catalog). `stripe:setup` creates Prices from this spec, and the console sells a keyed
// Price only when it still matches it (lib/billing/sale-prices.ts). One reading of the catalog for
// both, so the Price the tool creates and the Price the console accepts cannot disagree.
//
// Pure, with no server imports, so `scripts/stripe-setup.ts` can import it.

import {
	type AiPlanId,
	currentAiCatalogVersion,
	currentPlanCatalogVersion,
	type PriceByCurrency,
} from "@repo/plan-catalog";
import { PRICE_CATALOG_VERSION_METADATA_KEY, PRICE_LINE_METADATA_KEY, type PriceLine } from "./price-line";

/** A flat monthly price per unit (Pro per seat, the AI tiers), in MINOR units. */
export interface FlatSaleSpec {
	readonly kind: "flat";
	readonly line: PriceLine;
	readonly version: string;
	readonly usd: number;
	readonly eur: number;
}

/** The graduated runner-minutes price: free up to `included`, then a per-minute overage in cents. */
export interface MeterSaleSpec {
	readonly kind: "meter";
	readonly line: PriceLine;
	readonly version: string;
	readonly included: number;
	/** The USD overage per minute, in cents, as Stripe's decimal string (`"1.2"`). */
	readonly overageUsd: string;
	/** The EUR overage per minute, in cents, as Stripe's decimal string (`"1.1"`). */
	readonly overageEur: string;
}

/** Either kind of sale spec. */
export type SaleSpec = FlatSaleSpec | MeterSaleSpec;

/** The organization plan whose version prices the runner-minutes line (its overage and included minutes). */
const METER_PLAN = "pro";

/** A per-1000-minutes amount in minor units as a per-minute decimal string in the same unit. */
function perMinute(per1000: number): string {
	return String(per1000 / 1000);
}

/** A catalog price's USD and EUR amounts; throws when either is missing (every sold line has both, tested). */
function usdAndEur(price: PriceByCurrency, line: PriceLine): { usd: number; eur: number } {
	const { usd, eur } = price;
	if (usd === undefined || eur === undefined) throw new Error(`The ${line} catalog price lacks a USD or EUR amount.`);
	return { usd, eur };
}

/** The flat spec of an AI tier at the version on sale now. */
function aiSpec(line: PriceLine, tier: AiPlanId): FlatSaleSpec {
	const v = currentAiCatalogVersion(tier);
	return { kind: "flat", line, version: v.version, ...usdAndEur(v.price, line) };
}

/**
 * The spec `line` is sold on now, read from the current catalog version. Throws when the catalog has
 * no list price for it, which no sell-now line lacks (tested).
 */
export function saleSpec(line: PriceLine): SaleSpec {
	switch (line) {
		case "pro": {
			const v = currentPlanCatalogVersion("pro");
			if (!v.price) throw new Error("The Pro catalog version has no list price.");
			return { kind: "flat", line, version: v.version, ...usdAndEur(v.price, line) };
		}
		case "runner_minutes": {
			const v = currentPlanCatalogVersion(METER_PLAN);
			const included = v.limits["runner.includedMinutes"];
			if (!v.overagePer1000 || included === null) throw new Error("The Pro catalog version sells no overage.");
			return {
				kind: "meter",
				line,
				version: v.version,
				included,
				overageUsd: perMinute(v.overagePer1000.usd),
				overageEur: perMinute(v.overagePer1000.eur),
			};
		}
		case "ai_plus":
			return aiSpec(line, "ai_plus");
		case "ai_max":
			return aiSpec(line, "ai_max");
	}
}

/** The EUR tier fingerprint stored on a meter Price (list responses do not return EUR tiers). */
export function eurTierFingerprint(spec: MeterSaleSpec): string {
	return `${spec.included}:0|inf:${spec.overageEur}`;
}

/** The Price fields a sale is checked against: Stripe's `Price`, expanded with currency options and tiers. */
export interface SalePriceFields {
	readonly active: boolean;
	readonly currency: string;
	readonly unit_amount: number | null;
	readonly billing_scheme: string;
	readonly tiers_mode: string | null;
	readonly recurring: { readonly interval: string; readonly usage_type: string } | null;
	readonly tiers?: readonly {
		readonly up_to: number | null;
		readonly unit_amount: number | null;
		/** Stripe returns a decimal string; read through `decimal`. */
		readonly unit_amount_decimal: unknown;
	}[];
	readonly currency_options?: { readonly [currency: string]: { readonly unit_amount: number | null } };
	readonly metadata: { readonly [key: string]: string };
}

/** A decimal string as a number, or null. */
function decimal(v: unknown): number | null {
	if (v === null || v === undefined) return null;
	const n = Number(String(v));
	return Number.isFinite(n) ? n : null;
}

/**
 * Why `price` may not be sold as `spec` (empty when it may): it must be active, carry `spec`'s line and
 * catalog version in its metadata, bill monthly in USD with a EUR option, and charge exactly the
 * catalog's amounts. A Price that fails any of these is never sold; the configured id is used instead.
 */
export function saleMismatch(price: SalePriceFields, spec: SaleSpec): string[] {
	const out: string[] = [];
	if (!price.active) out.push("archived");
	const line = price.metadata[PRICE_LINE_METADATA_KEY];
	if (line !== spec.line) out.push(`line tag ${line ?? "(none)"} ≠ ${spec.line}`);
	const version = price.metadata[PRICE_CATALOG_VERSION_METADATA_KEY];
	if (version !== spec.version) out.push(`catalog version ${version ?? "(none)"} ≠ ${spec.version}`);
	if (price.currency !== "usd") out.push(`currency ${price.currency} ≠ usd`);
	if (price.recurring?.interval !== "month") out.push(`interval ${price.recurring?.interval ?? "(none)"} ≠ month`);
	if (spec.kind === "flat") {
		if (price.recurring?.usage_type !== "licensed") out.push("not licensed");
		if (price.unit_amount !== spec.usd) out.push(`USD ${price.unit_amount ?? "(none)"} ≠ ${spec.usd}`);
		const eur = price.currency_options?.eur?.unit_amount;
		if (eur !== spec.eur) out.push(`EUR ${eur ?? "(none)"} ≠ ${spec.eur}`);
		return out;
	}
	if (price.recurring?.usage_type !== "metered") out.push("not metered");
	if (price.billing_scheme !== "tiered" || price.tiers_mode !== "graduated") out.push("not tiered graduated");
	const tiers = price.tiers ?? [];
	const first = tiers[0];
	const second = tiers[1];
	const tiersMatch =
		tiers.length === 2 &&
		first?.up_to === spec.included &&
		(first.unit_amount ?? decimal(first.unit_amount_decimal)) === 0 &&
		second?.up_to === null &&
		decimal(second.unit_amount_decimal) === Number(spec.overageUsd);
	if (!tiersMatch) out.push(`USD tiers ≠ free ≤${spec.included}, then ${spec.overageUsd}¢/min`);
	if (!price.currency_options?.eur) out.push("EUR option missing");
	if (price.metadata.alethia_eur_tiers !== eurTierFingerprint(spec)) out.push("EUR tiers differ");
	return out;
}
