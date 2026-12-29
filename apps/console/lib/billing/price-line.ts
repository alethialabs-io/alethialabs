// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which sellable line a Stripe Price belongs to, read from the Price itself.
//
// A Price is immutable, so a new amount is a new Price: `stripe:setup` creates it, moves the lookup key
// to it, and the subscriptions that exist keep the Price they were sold on. The `STRIPE_PRICE_*` env ids
// name only the Price on sale TODAY, so a subscription on an earlier Price cannot be placed by them.
// `stripe:setup` therefore stamps every Price it creates with `metadata.alethia_line`, and every
// subscription payload carries its items' Price metadata, so the line stays readable for as long as the
// subscription lives. Only the platform writes Price metadata (it needs the account's secret key), which
// is the same trust `metadata.organization_id` on a subscription already rests on.
//
// This module is pure and has no server imports, so `scripts/stripe-setup.ts` writes the same keys and
// values the console reads.

/** The Price metadata key that names its sellable line. */
export const PRICE_LINE_METADATA_KEY = "alethia_line";

/** The Price metadata key that names the catalog version the Price was created for. */
export const PRICE_CATALOG_VERSION_METADATA_KEY = "alethia_catalog_version";

/**
 * The catalog version of every Price `stripe:setup` creates until versioned catalogs exist. A Price that
 * carries no version is treated as this one.
 */
export const INITIAL_CATALOG_VERSION = "1";

/**
 * The tag value that says "this Price is not one of the catalog's lines" (a hand-made custom price placed
 * on a catalog product). `stripe:setup` leaves such a Price alone, and the console reads it as untagged, so
 * only `metadata.plan` or an exact configured price id can place it.
 */
export const UNMANAGED_PRICE_LINE = "unmanaged";

/** Every line a Price can be tagged with. */
export const PRICE_LINES = ["pro", "runner_minutes", "ai_plus", "ai_max"] as const;

/** A sellable line: the Pro seat, the Pro runner-minutes meter, or a standalone AI tier. */
export type PriceLine = (typeof PRICE_LINES)[number];

/** The part of a Stripe Price this module reads. `metadata` is optional so a partial payload is safe. */
export interface PriceRef {
	id: string;
	metadata?: { [key: string]: string } | null;
}

/**
 * The line a Price is tagged with, or null when it carries no tag (a Price created before the tag
 * existed, or one not created by `stripe:setup`) or a value this build does not know.
 */
export function priceLineOf(price: PriceRef): PriceLine | null {
	const tagged = price.metadata?.[PRICE_LINE_METADATA_KEY];
	return PRICE_LINES.find((line) => line === tagged) ?? null;
}
