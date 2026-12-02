// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The hint text of the billing-address fields, shared by the address step of the purchase sheets
// (payer-declaration-form.tsx `BillingAddressForm`) and the card form's own address block
// (billing-checkout-form.tsx). They used to be one German company's address — "Acme GmbH",
// "123 Main St", "Berlin", "10115" — shown to every payer, including a Bulgarian individual buying
// for themselves. A hint describes what goes in the field, never a sample value: a sample names a
// country and a kind of payer, and both are already declared by the time this is asked.

/** The placeholder of each billing-address field. Empty means none: the label says it all. */
export const ADDRESS_PLACEHOLDERS = {
	/** The invoice's recipient — a person or a company, whichever the payer declared. */
	name: "Your name, or your company's",
	line1: "Street and number",
	line2: "Apartment, suite, floor",
	city: "",
	postalCode: "",
} as const;
