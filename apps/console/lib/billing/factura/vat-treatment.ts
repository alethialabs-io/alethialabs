// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The VAT treatment of a фактура issued to a BUSINESS (L6b): which rate it carries and which legal
// ground it prints. The manual source (manual.ts) uses it for the monthly фактура to Paddle and for
// Enterprise contracts. The Stripe path uses it too once the supplier is registered on the payment's
// date (`decideStripeVatTreatment`, which adds the consumer cells a checkout sells to); before that
// both paths print the one ground of checks.ts `noVatGround`, so they cannot disagree about an
// unregistered supplier.
//
// The decision, for a supplier registered under the VAT Act (ЗДДС), follows the buyer's country the
// way `thresholdCountersForSale` (@repo/legal/thresholds) does, from the same two lists
// (`SELLER_COUNTRY`, `EU_MEMBER_STATES` in @repo/legal/commerce):
//  - the buyer is in Bulgaria: a domestic supply, VAT at the standard 20% (Art. 66(1), point 1);
//  - the buyer is a business in another member state with a VAT number of that state: the place of
//    supply of the service is where the buyer is established (Art. 21(2)), no Bulgarian VAT, and the
//    buyer accounts for it (reverse charge, Art. 196 of Directive 2006/112/EC);
//  - the buyer is a business outside the EU (Paddle.com Market Ltd, UK): the place of supply is
//    outside Bulgaria (Art. 21(2)), no Bulgarian VAT and no reverse-charge statement.
// A buyer in another member state WITHOUT a VAT number of that state is refused: for a B2B service
// it is the number that evidences the business status Art. 21(2) depends on, and a consumer there is
// not a sale the manual source makes. The wording of each ground is printed on the document as is;
// the accountant's confirmation of it is an open question recorded on the PR.

import { EU_MEMBER_STATES, SELLER_COUNTRY } from "@repo/legal/commerce";
import { LEGAL_ENTITY } from "@repo/legal/entity";
import type { FacturaTaxGroup, FacturaVatTreatment } from "@/types/jsonb.types";
import { noVatGround } from "./checks";

/** The standard Bulgarian VAT rate, in percent (Art. 66(1), point 1 ЗДДС). */
const BG_STANDARD_VAT_PERCENT = 20;

/** The ground printed on a service to a business outside the EU (place of supply abroad). */
export const GROUND_OUTSIDE_SCOPE =
	"чл. 21, ал. 2 ЗДДС — мястото на изпълнение не е на територията на страната / " +
	"Art. 21(2) Bulgarian VAT Act — place of supply outside Bulgaria";

/** The ground printed on a service to a business in another member state (reverse charge). */
export const GROUND_EU_REVERSE_CHARGE =
	"чл. 21, ал. 2 ЗДДС — обратно начисляване / " +
	"Art. 21(2) Bulgarian VAT Act — reverse charge, Art. 196 of Directive 2006/112/EC";

/** The supplier facts the treatment depends on (`LEGAL_ENTITY` satisfies it). */
export interface SupplierVatFacts {
	vatRegistered: boolean;
	/** The supplier's own VAT number (`BG…`) once registered. */
	vatNumber: string | null;
}

/** The business the document is issued to, as far as the treatment needs it. */
export interface BuyerVatFacts {
	/** ISO 3166-1 alpha-2. */
	country: string;
	/** The buyer's VAT number with its prefix, when it has one. */
	vatNumber: string | null;
}

/** A decided treatment: the rate (0 when none is charged) and the ground (null when VAT is charged). */
export interface VatTreatment {
	treatment: FacturaVatTreatment;
	ratePercent: number;
	ground: string | null;
}

/** Why no treatment can be decided. */
export type VatTreatmentRefusal =
	| "supplier_vat_number_missing"
	| "eu_buyer_without_vat_number"
	| "no_ground_ruling";

/** The result of deciding the treatment. */
export type VatTreatmentDecision =
	| { ok: true; vat: VatTreatment }
	| { ok: false; reason: VatTreatmentRefusal; detail: string };

/** The member state a VAT number belongs to: its prefix, Greece's `EL` read as `GR`. */
function vatNumberCountry(vatNumber: string): string {
	const prefix = vatNumber.trim().slice(0, 2).toUpperCase();
	return prefix === "EL" ? "GR" : prefix;
}

/**
 * The VAT treatment of a service supplied by `supplier` to the business `buyer`. While the supplier
 * is not VAT-registered every buyer gets the Stripe path's ground (Art. 113(9)) and no VAT.
 */
export function decideVatTreatment(supplier: SupplierVatFacts, buyer: BuyerVatFacts): VatTreatmentDecision {
	if (!supplier.vatRegistered) {
		const ground = noVatGround(supplier);
		if (!ground) return { ok: false, reason: "no_ground_ruling", detail: "no ground is ruled for this supplier" };
		return { ok: true, vat: { treatment: "unregistered", ratePercent: 0, ground } };
	}
	if (!supplier.vatNumber?.trim()) {
		return {
			ok: false,
			reason: "supplier_vat_number_missing",
			detail: "the supplier is VAT-registered but has no VAT number to print (Art. 114(1), point 4)",
		};
	}
	const country = buyer.country.trim().toUpperCase();
	if (country === SELLER_COUNTRY) {
		return { ok: true, vat: { treatment: "domestic", ratePercent: BG_STANDARD_VAT_PERCENT, ground: null } };
	}
	if (EU_MEMBER_STATES.includes(country)) {
		const vat = buyer.vatNumber?.trim() ?? "";
		if (!vat || vatNumberCountry(vat) !== country) {
			return {
				ok: false,
				reason: "eu_buyer_without_vat_number",
				detail: `a business in ${country} needs a ${country === "GR" ? "EL" : country}-prefixed VAT number for the reverse charge (Art. 21(2))`,
			};
		}
		return { ok: true, vat: { treatment: "eu_reverse_charge", ratePercent: 0, ground: GROUND_EU_REVERSE_CHARGE } };
	}
	return { ok: true, vat: { treatment: "outside_scope", ratePercent: 0, ground: GROUND_OUTSIDE_SCOPE } };
}

/**
 * The buyer of a Stripe sale. Unlike the manual source, a Stripe checkout sells to consumers too: a
 * buyer is a BUSINESS exactly when it gave a tax id, and `vatNumber` is the id that may carry the
 * reverse charge (an `eu_vat` id, or the first one given).
 */
export interface StripeBuyerVatFacts extends BuyerVatFacts {
	business: boolean;
}

/** Why the Stripe path decides no treatment, beyond `VatTreatmentRefusal`. */
export type StripeVatTreatmentRefusal = VatTreatmentRefusal | "consumer_outside_eu";

/** The result of deciding a Stripe sale's treatment. */
export type StripeVatTreatmentDecision =
	| { ok: true; vat: VatTreatment }
	| { ok: false; reason: StripeVatTreatmentRefusal; detail: string };

/**
 * The VAT treatment of a service sold through the Stripe checkout by a REGISTERED supplier. It is
 * `decideVatTreatment` for a business, with the consumer cells the checkout adds:
 *  - a consumer in Bulgaria: domestic, 20%;
 *  - a consumer in another member state (or a buyer there whose tax id is not a VAT number of that
 *    state, which Stripe Tax also treats as a consumer): 20% Bulgarian VAT while the company's EU-wide
 *    B2C sales stay under the EUR 10,000 threshold (Directive 2006/112/EC Art. 59c, transposed
 *    in ЗДДС чл. 21; the research note stripe-direct-n18-2026-12.md states the threshold). Crossing it moves these to OSS, which this module does not model;
 *  - a consumer outside the EU: refused. The company sells to EU consumers only (decision of
 *    2026-12-01), and the ground such a document would print is not ruled.
 */
export function decideStripeVatTreatment(
	supplier: SupplierVatFacts,
	buyer: StripeBuyerVatFacts,
): StripeVatTreatmentDecision {
	if (!supplier.vatRegistered) return decideVatTreatment(supplier, buyer);
	const country = buyer.country.trim().toUpperCase();
	const vat = buyer.vatNumber?.trim() ?? "";
	const euBusiness = buyer.business && vat !== "" && vatNumberCountry(vat) === country;
	if (EU_MEMBER_STATES.includes(country) && country !== SELLER_COUNTRY && !euBusiness) {
		if (!supplier.vatNumber?.trim()) return decideVatTreatment(supplier, buyer);
		return { ok: true, vat: { treatment: "eu_consumer", ratePercent: BG_STANDARD_VAT_PERCENT, ground: null } };
	}
	if (!buyer.business && country !== SELLER_COUNTRY && !EU_MEMBER_STATES.includes(country)) {
		return {
			ok: false,
			reason: "consumer_outside_eu",
			detail: `a consumer in ${country || "an unknown country"} is outside the EU; the checkout sells to EU consumers only`,
		};
	}
	return decideVatTreatment(supplier, buyer);
}

/**
 * The Н-18 tax group (данъчна група, Наредба Н-18 чл. 27, ал. 1) of a line at `ratePercent`: "Б" for
 * the standard 20%, "А" for a line on which no VAT is charged (reverse charge, place of supply
 * abroad). Printed on every line of a document that serves as the чл. 52о document. The groups for
 * "А" lines are the research's reading (stripe-direct-n18-2026-12.md §2.2), pending the accountant.
 */
export function taxGroupOf(ratePercent: number): FacturaTaxGroup {
	return ratePercent === BG_STANDARD_VAT_PERCENT ? "Б" : "А";
}

/** VAT of `taxBaseMinor` at `ratePercent`, rounded half away from zero to the minor unit. */
export function vatAmountMinor(taxBaseMinor: number, ratePercent: number): number {
	const rounded = Math.round((Math.abs(taxBaseMinor) * ratePercent) / 100);
	return taxBaseMinor < 0 && rounded !== 0 ? -rounded : rounded;
}

// ── The supplier's VAT status on a given day ────────────────────────────────────────────────
//
// Whether the supplier was VAT-registered on the day of a document's chargeable event, and with
// which number. The company is registered under ЗДДС чл. 100, ал. 1 from 01.12.2026 (BG208913663),
// so a фактура for a payment on or after that day is a registered supplier's document (VAT, its VAT
// number, a per-cell ground), and one for an earlier payment stays a чл. 113, ал. 9 document. The
// answer is DATE-AWARE on purpose: a replay or a sweeper retry of a November payment issued in
// December must still say чл. 113, ал. 9, and a December payment must not.
//
// THE SOURCE. `LEGAL_ENTITY.vatRegisteredFrom` (packages/legal, YYYY-MM-DD) and
// `LEGAL_ENTITY.vatNumber`. `vatRegistered` is the package flag the go-live PR set to `true`; it is read
// only when no registration date is recorded, so an entity record without a date behaves exactly as
// it did before this file existed. The date is read through an `in` check because the field lands
// in packages/legal separately (#8320); until it does, every document is a чл. 113, ал. 9 one, as
// today.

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
