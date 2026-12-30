// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Stripe lookup keys of the catalog's Prices.
//
// A Price is immutable and holds at most ONE lookup key. Each sellable line has a SELL-NOW key, held by
// the Price new buyers get: checkout asks Stripe for the Price holding it (lib/billing/sale-prices.ts),
// and `stripe:setup` moves it to a new Price when the line's terms change (`transfer_lookup_key`). The
// Price it moves the key away from is given its VERSIONED key, `<sell-now key>__v<catalog version>`, so
// every Price the platform created stays findable by key after it stops being sold, and a subscription
// payload's Price names its line by key even if its metadata tag were missing.
//
// Pure, with no server imports, so `scripts/stripe-setup.ts` writes the same keys the console reads.

import {
	INITIAL_CATALOG_VERSION,
	PRICE_CATALOG_VERSION_METADATA_KEY,
	PRICE_LINE_METADATA_KEY,
	PRICE_LINES,
	type PriceLine,
	type PriceRef,
	priceLineOf,
} from "./price-line";

/** The sell-now lookup key of each line: the key the Price on sale today holds. */
export const SELL_NOW_LOOKUP_KEYS: Readonly<Record<PriceLine, string>> = {
	pro: "alethia_pro_monthly",
	runner_minutes: "alethia_runner_minutes_pro",
	ai_plus: "alethia_ai_plus_monthly",
	ai_max: "alethia_ai_max_monthly",
};

/** What separates a sell-now key from the catalog version in a versioned key. */
const VERSION_SEPARATOR = "__v";

/** A catalog version as it may appear in a key: letters, digits, `.`, `-` and `_`. */
const VERSION_PATTERN = /^[A-Za-z0-9._-]+$/;

/**
 * The versioned lookup key of `line` at catalog `version`, e.g. `alethia_pro_monthly__v1`. Throws on a
 * version that could not be read back from the key.
 */
export function versionedLookupKey(line: PriceLine, version: string): string {
	if (!VERSION_PATTERN.test(version)) throw new Error(`Catalog version "${version}" cannot be part of a lookup key.`);
	return `${SELL_NOW_LOOKUP_KEYS[line]}${VERSION_SEPARATOR}${version}`;
}

/** The catalog version a Price was created for: its metadata, or the first version for an untagged Price. */
export function catalogVersionOf(price: PriceRef): string {
	return price.metadata?.[PRICE_CATALOG_VERSION_METADATA_KEY] || INITIAL_CATALOG_VERSION;
}

/** What a lookup key says about a Price: its line, and whether it is the line's sell-now key. */
export interface LookupKeyMeaning {
	line: PriceLine;
	sellNow: boolean;
}

/** The line a lookup key names, or null for a key the platform does not write (or no key). */
export function readLookupKey(key: string | null | undefined): LookupKeyMeaning | null {
	if (!key) return null;
	for (const line of PRICE_LINES) {
		const sellNow = SELL_NOW_LOOKUP_KEYS[line];
		if (key === sellNow) return { line, sellNow: true };
		const prefix = `${sellNow}${VERSION_SEPARATOR}`;
		if (key.startsWith(prefix) && VERSION_PATTERN.test(key.slice(prefix.length))) return { line, sellNow: false };
	}
	return null;
}

/** A Price as a subscription payload carries it: its id, metadata and lookup key. */
export interface KeyedPriceRef extends PriceRef {
	lookup_key?: string | null;
}

/**
 * The line a Price sells, read off the Price itself: its `metadata.alethia_line` tag when it has one,
 * and its lookup key only when it has NO tag. Any tag decides, including `unmanaged` and a value this
 * build does not know (both read as null, as `priceLineOf` reads them): the tag is written once, at
 * creation, while a key moves between Prices. Null when the Price carries neither.
 */
export function priceLineOfPrice(price: KeyedPriceRef): PriceLine | null {
	if (price.metadata?.[PRICE_LINE_METADATA_KEY]) return priceLineOf(price);
	return readLookupKey(price.lookup_key)?.line ?? null;
}
