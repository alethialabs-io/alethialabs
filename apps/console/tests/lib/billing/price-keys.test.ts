// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/billing/price-keys.ts: the sell-now and versioned lookup keys the console reads and
// scripts/stripe-setup.ts writes, and what a Price's tag or key says about its line.

import { describe, expect, it } from "vitest";
import {
	catalogVersionOf,
	priceLineOfPrice,
	readLookupKey,
	SELL_NOW_LOOKUP_KEYS,
	versionedLookupKey,
} from "@/lib/billing/price-keys";
import { PRICE_LINES } from "@/lib/billing/price-line";

describe("lookup keys", () => {
	it("pins the sell-now keys: they are the keys already on the live account's prices", () => {
		expect(SELL_NOW_LOOKUP_KEYS).toEqual({
			pro: "alethia_pro_monthly",
			runner_minutes: "alethia_runner_minutes_pro",
			ai_plus: "alethia_ai_plus_monthly",
			ai_max: "alethia_ai_max_monthly",
		});
	});

	it("gives every line a distinct sell-now key, none a prefix of another's versioned key", () => {
		const keys = PRICE_LINES.map((line) => SELL_NOW_LOOKUP_KEYS[line]);
		expect(new Set(keys).size).toBe(keys.length);
		for (const line of PRICE_LINES) {
			expect(readLookupKey(versionedLookupKey(line, "1"))).toEqual({ line, sellNow: false });
			expect(readLookupKey(SELL_NOW_LOOKUP_KEYS[line])).toEqual({ line, sellNow: true });
		}
	});

	it("builds a versioned key from the catalog version, and refuses a version a key cannot carry", () => {
		expect(versionedLookupKey("pro", "1")).toBe("alethia_pro_monthly__v1");
		expect(versionedLookupKey("ai_max", "2027-03.1")).toBe("alethia_ai_max_monthly__v2027-03.1");
		expect(() => versionedLookupKey("pro", "")).toThrow(/cannot be part of a lookup key/);
		expect(() => versionedLookupKey("pro", "1 2")).toThrow(/cannot be part of a lookup key/);
	});

	it.each([null, undefined, "", "pro_special", "alethia_pro_monthly__v", "alethia_pro_monthly__v1 ", "xalethia_pro_monthly"])(
		"reads %j as no platform key",
		(key) => {
			expect(readLookupKey(key)).toBeNull();
		},
	);

	it("reads a price's catalog version from its metadata, the first version when untagged", () => {
		expect(catalogVersionOf({ id: "p", metadata: { alethia_catalog_version: "2" } })).toBe("2");
		expect(catalogVersionOf({ id: "p", metadata: {} })).toBe("1");
		expect(catalogVersionOf({ id: "p" })).toBe("1");
	});
});

describe("priceLineOfPrice", () => {
	it("reads the tag first, and the key only when the price has no tag", () => {
		expect(priceLineOfPrice({ id: "p", metadata: { alethia_line: "ai_plus" }, lookup_key: "alethia_pro_monthly" })).toBe(
			"ai_plus",
		);
		expect(priceLineOfPrice({ id: "p", metadata: {}, lookup_key: "alethia_pro_monthly__v1" })).toBe("pro");
		expect(priceLineOfPrice({ id: "p", lookup_key: "alethia_runner_minutes_pro" })).toBe("runner_minutes");
		expect(priceLineOfPrice({ id: "p", metadata: {}, lookup_key: null })).toBeNull();
	});

	it("a tag it does not know, `unmanaged` included, decides as no line: the key is not read", () => {
		expect(priceLineOfPrice({ id: "p", metadata: { alethia_line: "unmanaged" }, lookup_key: "alethia_pro_monthly" })).toBeNull();
		expect(priceLineOfPrice({ id: "p", metadata: { alethia_line: "pro_v9" }, lookup_key: "alethia_pro_monthly" })).toBeNull();
	});
});
