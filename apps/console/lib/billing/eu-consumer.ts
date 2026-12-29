// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Who is an EU consumer, as a pure predicate both halves of a purchase read: the tax location and the
// VAT-inclusive price an EU consumer is shown before the subscription exists. The CURRENCY is no longer
// decided here — every EU/EEA payer, consumer or business, is billed in EUR (lib/billing/sale-currency.ts,
// ruling 2026-12-29). No server imports: the sheets are client components.

import { EU_MEMBER_STATES } from "@repo/legal/commerce";

/** The buyer facts a currency or tax-location decision reads: the declared capacity and country. */
export interface DeclaredBuyer {
	/** `consumer` or `organization` as declared; anything else (or nothing) is not a consumer. */
	readonly capacity: string | null | undefined;
	readonly billingCountry: string | null | undefined;
}

/** True for a two-letter country code in the EU, after trimming and upper-casing. */
export function isEuCountry(country: string | null | undefined): boolean {
	const iso = country?.trim().toUpperCase() ?? "";
	return iso.length === 2 && EU_MEMBER_STATES.includes(iso);
}

/** Whether the buyer is a CONSUMER declared in an EU member state (Bulgaria included). */
export function isEuConsumer(buyer: DeclaredBuyer): boolean {
	return buyer.capacity === "consumer" && isEuCountry(buyer.billingCountry);
}
