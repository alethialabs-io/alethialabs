// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { EU_MEMBER_STATES, PAYER_CAPACITIES, SELLER_COUNTRY } from "./commerce";
import {
	BG_STANDARD_VAT_RATE_PERCENT,
	type CommerceProvider,
	directSaleCell,
	directSaleMarketOpen,
	marketOpenFor,
	SELLER_FOR_PROVIDER,
} from "./commerce-direct";
import { MOR_MARKETS } from "./mor-markets";

const OTHER_EU = EU_MEMBER_STATES.filter((c) => c !== SELLER_COUNTRY);
const NON_EU = ["US", "GB", "CH", "NO", "JP", "IN", "BR"];

describe("SELLER_FOR_PROVIDER", () => {
	it("names Alethia as the seller for Stripe and Paddle for Paddle", () => {
		expect(SELLER_FOR_PROVIDER).toEqual({ stripe: "alethia", paddle: "paddle" });
	});
});

describe("directSaleCell — EU consumers", () => {
	it("opens every EU member state, Bulgaria included, at Bulgarian VAT 20%", () => {
		expect(BG_STANDARD_VAT_RATE_PERCENT).toBe(20);
		for (const country of EU_MEMBER_STATES) {
			expect(directSaleCell(country, "consumer")).toEqual({
				open: true,
				cell: { kind: "eu_consumer", country, capacity: "consumer", vatTreatment: "bg_vat", vatRatePercent: 20 },
			});
		}
	});

	it("ignores the VAT-number status for a consumer", () => {
		expect(directSaleCell("DE", "consumer", true).open).toBe(true);
		expect(directSaleCell("DE", "consumer", false).open).toBe(true);
	});
});

describe("directSaleCell — consumers outside the EU", () => {
	it("refuses every non-EU country", () => {
		for (const country of NON_EU) {
			expect(directSaleCell(country, "consumer")).toEqual({ open: false, reason: "non_eu_consumer" });
		}
	});

	it("reads Greece by its country code, not its VAT prefix", () => {
		expect(directSaleCell("GR", "consumer").open).toBe(true);
		expect(directSaleCell("EL", "consumer")).toEqual({ open: false, reason: "non_eu_consumer" });
	});
});

describe("directSaleCell — Bulgarian organizations", () => {
	it("opens at Bulgarian VAT 20% whatever the VAT-number status", () => {
		for (const vatIdGiven of [true, false, null]) {
			expect(directSaleCell("BG", "organization", vatIdGiven)).toEqual({
				open: true,
				cell: {
					kind: "bg_organization",
					country: "BG",
					capacity: "organization",
					vatTreatment: "bg_vat",
					vatRatePercent: 20,
				},
			});
		}
	});
});

describe("directSaleCell — organizations elsewhere in the EU", () => {
	it("opens with a VAT number, under the reverse charge", () => {
		for (const country of OTHER_EU) {
			expect(directSaleCell(country, "organization", true)).toEqual({
				open: true,
				cell: {
					kind: "eu_organization_reverse_charge",
					country,
					capacity: "organization",
					vatTreatment: "eu_reverse_charge",
					vatRatePercent: 0,
				},
			});
		}
	});

	it("refuses without a VAT number", () => {
		for (const country of OTHER_EU) {
			expect(directSaleCell(country, "organization", false)).toEqual({ open: false, reason: "vat_id_required" });
		}
	});

	it("refuses an undeclared VAT-number status rather than guessing", () => {
		expect(directSaleCell("DE", "organization", null)).toEqual({ open: false, reason: "vat_status_not_declared" });
		expect(directSaleCell("DE", "organization")).toEqual({ open: false, reason: "vat_status_not_declared" });
	});
});

describe("directSaleCell — organizations outside the EU", () => {
	it("opens outside the scope of Bulgarian VAT, whatever the VAT-number status", () => {
		for (const country of NON_EU) {
			for (const vatIdGiven of [true, false, null]) {
				expect(directSaleCell(country, "organization", vatIdGiven)).toEqual({
					open: true,
					cell: {
						kind: "non_eu_organization",
						country,
						capacity: "organization",
						vatTreatment: "outside_scope",
						vatRatePercent: 0,
					},
				});
			}
		}
	});
});

describe("directSaleCell — fail-closed inputs", () => {
	it("refuses a missing or malformed country", () => {
		for (const country of [null, undefined, "", "  ", "DEU", "D", "1A", "D-"]) {
			expect(directSaleCell(country, "consumer")).toEqual({ open: false, reason: "country_missing" });
		}
	});

	it("normalises case and surrounding whitespace", () => {
		expect(directSaleCell(" de ", "consumer").open).toBe(true);
		expect(directSaleCell("us", "organization").open).toBe(true);
	});

	it("refuses an undeclared capacity", () => {
		expect(directSaleCell("BG", null)).toEqual({ open: false, reason: "capacity_not_declared" });
		expect(directSaleCell("BG", undefined)).toEqual({ open: false, reason: "capacity_not_declared" });
	});
});

describe("directSaleMarketOpen", () => {
	it("agrees with directSaleCell for every capacity and status", () => {
		for (const country of [...EU_MEMBER_STATES, ...NON_EU]) {
			for (const capacity of PAYER_CAPACITIES) {
				for (const vatIdGiven of [true, false, null]) {
					expect(directSaleMarketOpen(country, capacity, vatIdGiven)).toBe(
						directSaleCell(country, capacity, vatIdGiven).open,
					);
				}
			}
		}
	});
});

describe("marketOpenFor", () => {
	it("answers Stripe from the direct-sale rule", () => {
		expect(marketOpenFor("stripe", "DE", "consumer")).toBe(true);
		expect(marketOpenFor("stripe", "US", "consumer")).toBe(false);
		expect(marketOpenFor("stripe", "US", "organization")).toBe(true);
		expect(marketOpenFor("stripe", "FR", "organization", true)).toBe(true);
		expect(marketOpenFor("stripe", "FR", "organization", false)).toBe(false);
		expect(marketOpenFor("stripe", "BG", "organization", null)).toBe(true);
	});

	it("answers Paddle from MOR_MARKETS, which is empty, so it refuses every buyer", () => {
		expect(MOR_MARKETS).toEqual([]);
		for (const country of [...EU_MEMBER_STATES, ...NON_EU]) {
			for (const capacity of PAYER_CAPACITIES) {
				for (const vatIdGiven of [true, false, null]) {
					expect(marketOpenFor("paddle", country, capacity, vatIdGiven)).toBe(false);
				}
			}
		}
	});

	it("refuses an undeclared buyer for every provider", () => {
		const providers: readonly CommerceProvider[] = ["stripe", "paddle"];
		for (const provider of providers) {
			expect(marketOpenFor(provider, null, "consumer")).toBe(false);
			expect(marketOpenFor(provider, "DE", null)).toBe(false);
		}
	});
});
