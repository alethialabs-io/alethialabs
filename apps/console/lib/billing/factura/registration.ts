// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Whether the supplier was VAT-registered on the day of a document's chargeable event, and with
// which number. The company is registered under ЗДДС чл. 100, ал. 1 from 01.12.2026 (BG208913663),
// so a фактура for a payment on or after that day is a registered supplier's document (VAT, its VAT
// number, a per-cell ground), and one for an earlier payment stays a чл. 113, ал. 9 document. The
// answer is DATE-AWARE on purpose: a replay or a sweeper retry of a November payment issued in
// December must still say чл. 113, ал. 9, and a December payment must not.
//
// THE SOURCE. `LEGAL_ENTITY.vatRegisteredFrom` (packages/legal, YYYY-MM-DD) and
// `LEGAL_ENTITY.vatNumber`. `vatRegistered` is the commerce switch the go-live PR flips; it is read
// only when no registration date is recorded, so an entity record without a date behaves exactly as
// it did before this file existed. The date is read through an `in` check because the field lands
// in packages/legal separately (#8320); until it does, every document is a чл. 113, ал. 9 one, as
// today.
// Server-only.

import { LEGAL_ENTITY } from "@repo/legal/entity";
import type { SupplierVatFacts } from "./vat-treatment";

/** What the supplier's VAT status on a given day depends on (`LEGAL_ENTITY` satisfies it). */
export interface SupplierVatProfile {
	/** The commerce switch; decides only when `vatRegisteredFrom` is absent. */
	vatRegistered: boolean;
	/** The supplier's own VAT number (`BG…`) once registered. */
	vatNumber?: string | null;
	/** YYYY-MM-DD: the first day the registration is in effect. */
	vatRegisteredFrom?: string | null;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The supplier's profile as the entity record states it today. */
export function supplierVatProfile(): SupplierVatProfile {
	const from =
		"vatRegisteredFrom" in LEGAL_ENTITY && typeof LEGAL_ENTITY.vatRegisteredFrom === "string"
			? LEGAL_ENTITY.vatRegisteredFrom
			: null;
	const vatNumber: unknown = LEGAL_ENTITY.vatNumber;
	return {
		vatRegistered: LEGAL_ENTITY.vatRegistered,
		vatNumber: typeof vatNumber === "string" ? vatNumber : null,
		vatRegisteredFrom: from,
	};
}

/**
 * True when `supplier` was VAT-registered on `day` (YYYY-MM-DD, the chargeable date in Sofia). With a
 * registration date recorded, that date alone decides; without one, the commerce switch does.
 */
export function registeredOn(supplier: SupplierVatProfile, day: string): boolean {
	const from = supplier.vatRegisteredFrom?.trim();
	if (from && ISO_DAY.test(from)) return day >= from;
	return supplier.vatRegistered;
}

/** The facts `decideVatTreatment` reads, for a document whose chargeable event fell on `day`. */
export function supplierFactsOn(supplier: SupplierVatProfile, day: string): SupplierVatFacts {
	const registered = registeredOn(supplier, day);
	return { vatRegistered: registered, vatNumber: registered ? (supplier.vatNumber?.trim() ?? null) : null };
}
