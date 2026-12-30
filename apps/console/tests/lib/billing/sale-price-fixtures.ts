// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Stripe Prices for the sale tests: a Price holding a line's sell-now key that matches the catalog
// exactly (lib/billing/sale-price-spec.ts), as `stripe:setup` creates it.

import type { PriceLine } from "@/lib/billing/price-line";
import { eurTierFingerprint, saleSpec } from "@/lib/billing/sale-price-spec";

/** The sell-now key of each line. */
export const KEY: Readonly<Record<PriceLine, string>> = {
	pro: "alethia_pro_monthly",
	runner_minutes: "alethia_runner_minutes_pro",
	ai_plus: "alethia_ai_plus_monthly",
	ai_max: "alethia_ai_max_monthly",
};

/** An active Price holding `line`'s sell-now key that matches the catalog exactly, as stripe:setup creates it. */
export function matching(id: string, line: PriceLine, key: string = KEY[line]) {
	const spec = saleSpec(line);
	const metadata: Record<string, string> = { alethia_line: line, alethia_catalog_version: spec.version };
	if (spec.kind === "flat") {
		return {
			id,
			lookup_key: key,
			active: true,
			currency: "usd",
			unit_amount: spec.usd,
			billing_scheme: "per_unit",
			tiers_mode: null,
			recurring: { interval: "month", usage_type: "licensed" },
			currency_options: { usd: { unit_amount: spec.usd }, eur: { unit_amount: spec.eur } },
			metadata,
		};
	}
	return {
		id,
		lookup_key: key,
		active: true,
		currency: "usd",
		unit_amount: null,
		billing_scheme: "tiered",
		tiers_mode: "graduated",
		recurring: { interval: "month", usage_type: "metered" },
		tiers: [
			{ up_to: spec.included, unit_amount: 0, unit_amount_decimal: "0" },
			{ up_to: null, unit_amount: null, unit_amount_decimal: spec.overageUsd },
		],
		currency_options: { usd: { unit_amount: null }, eur: { unit_amount: null } },
		metadata: { ...metadata, alethia_eur_tiers: eurTierFingerprint(spec) },
	};
}

