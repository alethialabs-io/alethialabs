// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Issues the Bulgarian фактура for a paid Stripe invoice (#7368). It replaces the Odoo client: the
// console takes the number, keeps the document, and renders the PDF itself. Stripe stays the
// payment rail; this is a thin layer on its paid invoice (ruling of 2026-11-23).
//
// THE ORDER OF WRITES, and why each step sits where it does:
//  1. The checks in `checks.ts`, and the EUR rate for a non-EUR invoice. All run BEFORE a number is
//     taken, so an invoice that cannot produce a compliant document never spends one.
//  2. One transaction takes the next number (UPDATE … RETURNING on `factura_series`) and inserts the
//     `factura` row with its snapshot. A rollback returns the number, and the database refuses to
//     commit a number with no row (programmables.sql), so the series has no gaps.
//  3. The PDF is rendered from the snapshot, stored, and attached to the row with its SHA-256. If
//     that fails, the фактура still exists (number and snapshot are committed), the outcome says
//     `pdf_failed`, and a replay of the event renders it again from the same snapshot.
//
// FROM THE REGISTRATION (vat-treatment.ts `registeredOn`: a payment on or after `vatRegisteredFrom`, 2026-12-01) the
// checks in step 1 are the registered supplier's: the buyer's VAT treatment (vat-treatment.ts
// `decideStripeVatTreatment`: BG and EU consumers 20%, an EU business reverse charge, a business
// outside the EU out of scope), the tax Stripe charged checked against it (`vat_mismatch`), VIES asked
// about a reverse-charge buyer's number (its answer kept on the row as evidence; see VIES UNAVAILABLE
// below), and, for a card
// payment, the Наредба Н-18 чл. 52о data (snapshot.ts): the e-shop's NRA number and Stripe's transaction
// reference. The фактура then IS the e-shop's per-payment document (чл. 52о, ал. 3), and it reaches
// the customer at the time of payment because the same `invoice.payment_succeeded` handler that
// issues it here sends the receipt with it attached (lib/billing/webhook-handler.ts → invoices.ts,
// then lib/email/billing-email.ts `sendReceiptEmail`). A payment dated before the registration
// keeps the чл. 113, ал. 9 checks, unchanged.
//
// VIES UNAVAILABLE at payment (research stripe-direct-open-questions-2026-12.md §11). The reverse
// charge rests on the buyer being a taxable person, and VIES is the evidence of it. When VIES gives
// no answer, the фактура is issued on the reverse charge ONLY when the same number was confirmed
// valid before (`priorVies`: an earlier фактура's VIES answer, or Stripe's verification of the
// customer's tax id), and that earlier confirmation is kept on the row (`vies_evidence.prior`). The
// sweeper then asks VIES again inside the five days and keeps the answer on the invoice row
// (sweeper.ts step 2b); an `invalid` answer pages the operator to correct it. With no earlier
// confirmation the document is HELD (`vies_unavailable`): no number is taken, the invoice stays
// pending, and the sweeper's hourly retry asks VIES again until it answers or the operator acts.
//
// IDEMPOTENT on (Stripe invoice id, kind, refund id, manual key), the refund id and the manual key NULL
// for a Stripe фактура: a replay finds the issued row and returns it. Two
// concurrent issuers for one invoice race on that unique key; the loser's insert does nothing, its
// transaction is rolled back (returning its number), and it returns the winner's row.
//
// It never throws. Every way of not producing a compliant фактура is a named `FacturaFailure`, and
// lib/billing/invoices.ts leaves the invoice pending and alerts the operator (EA-7).
// Server-only.

import { createHash } from "node:crypto";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type Stripe from "stripe";
import { deploymentMode } from "@/lib/billing/config";
import { ecbEurRate, type EurRate, type EurRateLookup, toEurMinor } from "@/lib/billing/ecb-rate";
import { getStripe } from "@/lib/billing/stripe";
import { checkVatNumber, type ViesResult } from "@/lib/billing/vies";
import { getServiceDb } from "@/lib/db";
import {
	FACTURA_SERIES_BG,
	type Factura,
	type FacturaInsert,
	factura,
	facturaSeries,
} from "@/lib/db/schema";
import { log } from "@/lib/observability/log";
import { storage } from "@/lib/storage";
import {
	creditNotePdfKey,
	INVOICE_PDF_BUCKET,
	invoicePdfKey,
	manualFacturaPdfKey,
} from "@/lib/storage/invoice-pdf";
import type { FacturaEshopDocument, FacturaViesEvidence, FacturaViesPrior } from "@/types/jsonb.types";
import {
	type FacturaFailure,
	type FacturaSource,
	isLegalInvoiceNumber,
	missingRecipientDetails,
	noVatGround,
	stripeTaxMinor,
	vatCharged,
	vatMatches,
} from "./checks";
import { renderFacturaPdf } from "./render-pdf";
import {
	buildEshopDocument,
	buildFacturaSnapshot,
	discountMinor,
	eshopNumber,
	orderNumberOf,
	type PaymentFacts,
	type PaymentLookup,
	type RegisteredInputs,
	stripePaymentLookup,
} from "./snapshot";
import {
	decideStripeVatTreatment,
	registeredOn,
	type SupplierVatProfile,
	supplierFactsOn,
	supplierVatProfile,
	type VatTreatment,
	vatAmountMinor,
} from "./vat-treatment";

/** The issued фактура: what the invoice mirror records and the receipt attaches. */
export interface IssuedFactura {
	/** The ten-digit number (Art. 114(1), point 2), e.g. "0000000001". */
	number: string;
	/** ISO currency code, lower-case (Stripe's convention). */
	currency: string;
	/** The no-VAT ground the фактура states. */
	vatGround: string;
	/** The object-storage key of the PDF. */
	pdfKey: string;
	/** The PDF bytes. */
	pdf: Uint8Array;
}

/**
 * Called by `documentFor` when IT attached the PDF to the row: the attach is a one-time
 * compare-and-set, so exactly one caller runs this per document, whichever path rendered it (the
 * issuer, a replay, the sweeper). The claim for doing something once per document, such as emailing
 * a credit note (credit-note.ts). Its failure is the caller's to log; it never undoes the document.
 */
/** A transaction on the service connection, as `issueInSeries` hands it to `inTransaction`. */
export type ServiceTx = Parameters<Parameters<ReturnType<typeof getServiceDb>["transaction"]>[0]>[0];

export type OnPdfAttached = (row: Factura, pdf: Uint8Array) => Promise<void>;

/** The result of asking for a фактура: the compliant document, or why there is none. */
export type FacturaOutcome =
	| { ok: true; factura: IssuedFactura }
	| { ok: false; reason: FacturaFailure; detail: string };

/** The database side of issuing, so the order of writes is testable without Postgres. */
export interface FacturaStore {
	/** The issued фактура (kind `invoice`) for a Stripe invoice, or null. */
	findIssued(stripeInvoiceId: string): Promise<Factura | null>;
	/**
	 * In one transaction: takes the next number, builds the row from it, inserts it. Returns the new
	 * row, or null when another issuer inserted one for the same Stripe invoice first (the
	 * transaction is then rolled back, so the number taken here is returned).
	 */
	issue(build: (number: string) => FacturaInsert): Promise<Factura | null>;
	/** Attaches the PDF to a row that has none yet; true when this call attached it, false when one already was. */
	attachPdf(id: string, pdfKey: string, pdfSha256: string): Promise<boolean>;
}

/** Where PDFs are kept (the console's object storage satisfies it). */
export interface FacturaPdfStorage {
	put(bucket: string, key: string, body: Uint8Array, contentType: string): Promise<void>;
	get(bucket: string, key: string): Promise<Uint8Array | null>;
}

/** Everything `requestFactura` reads from outside, replaceable in tests. */
export interface IssueDeps {
	store: FacturaStore;
	pdfStorage: FacturaPdfStorage;
	rateLookup: EurRateLookup;
	render: typeof renderFacturaPdf;
	/** The supplier's VAT profile; its status on the payment's date decides the rules (vat-treatment.ts `registeredOn`). */
	supplier: SupplierVatProfile;
	/** The payment of a paid Stripe invoice (snapshot.ts), for the чл. 52о data. */
	payments: PaymentLookup;
	/** VIES, for a reverse-charge buyer's VAT number (lib/billing/vies.ts). */
	vies: (country: string, vatNumber: string) => Promise<ViesResult>;
	/**
	 * An earlier confirmation that `vatNumber` was VIES-valid, or null (see VIES UNAVAILABLE above).
	 * Asked only when VIES gives no answer. Never throws: a lookup that fails is no confirmation.
	 */
	priorVies: (orgId: string, vatNumber: string, stripeCustomerId: string | null) => Promise<FacturaViesPrior | null>;
	/** The e-shop's NRA number, or null when none is configured (snapshot.ts). */
	eshopNumber: () => string | null;
	now: () => Date;
}

/** Thrown inside the issuing transaction to roll it back when another issuer won the race. */
class LostRace extends Error {}

/**
 * Whether this instance issues фактури at all. Only Alethia's own hosted instance is the supplier
 * (LEGAL_ENTITY: its ЕИК and its one numbered series); a self-managed instance billing through its
 * own Stripe account is not, so it never takes a number or writes a фактура.
 */
export function issuesFacturi(): boolean {
	return deploymentMode() === "hosted";
}

/**
 * In one transaction: takes the next number of the one series, builds the row from it and inserts
 * it. Returns the row, or null when another issuer already inserted the document with the same
 * idempotency key — the Stripe document key for `stripe`, the operator key for `manual` (manual.ts)
 * — in which case the transaction is rolled back and the number taken here is returned. Both
 * sources draw from the same counter, so their numbers interleave without a gap.
 */
export async function issueInSeries(
	build: (number: string) => FacturaInsert,
	keyedBy: "stripe" | "manual",
	inTransaction?: (tx: ServiceTx, row: Factura) => Promise<void>,
): Promise<Factura | null> {
	// Every source (Stripe, sweeper, credit note, manual) takes its number here, so this is the
	// backstop: off Alethia's hosted instance no number is taken, whatever the caller checked.
	if (!issuesFacturi()) throw new Error("only Alethia's hosted instance issues фактури");
	const target =
		keyedBy === "manual"
			? [factura.manualKey]
			: [factura.stripeInvoiceId, factura.kind, factura.stripeRefundId, factura.manualKey];
	try {
		return await getServiceDb().transaction(async (tx) => {
			const [series] = await tx
				.update(facturaSeries)
				.set({ lastNumber: sql`${facturaSeries.lastNumber} + 1`, updatedAt: new Date() })
				.where(eq(facturaSeries.id, FACTURA_SERIES_BG))
				.returning({ lastNumber: facturaSeries.lastNumber });
			if (!series) throw new Error(`factura series ${FACTURA_SERIES_BG} is not seeded`);
			const [row] = await tx
				.insert(factura)
				.values(build(String(series.lastNumber).padStart(10, "0")))
				.onConflictDoNothing({ target })
				.returning();
			if (!row) throw new LostRace();
			// A write that must commit with the document or not at all: a manual document's operator
			// record (#9137), which programmables.sql requires at COMMIT.
			if (inTransaction) await inTransaction(tx, row);
			return row;
		});
	} catch (err) {
		if (err instanceof LostRace) return null;
		throw err;
	}
}

/** The Postgres store, through the service role (the tables admit no app-role write). */
export const dbFacturaStore: FacturaStore = {
	async findIssued(stripeInvoiceId) {
		const [row] = await getServiceDb()
			.select()
			.from(factura)
			.where(and(eq(factura.stripeInvoiceId, stripeInvoiceId), eq(factura.kind, "invoice")))
			.limit(1);
		return row ?? null;
	},
	async issue(build) {
		return issueInSeries(build, "stripe");
	},
	async attachPdf(id, pdfKey, pdfSha256) {
		const attached = await getServiceDb()
			.update(factura)
			.set({ pdfKey, pdfSha256 })
			.where(and(eq(factura.id, id), isNull(factura.pdfKey)))
			.returning({ id: factura.id });
		return attached.length > 0;
	},
};

/** The VAT number as compared across records: upper-case, no spaces, dots or dashes. */
function comparableVatNumber(vatNumber: string): string {
	return vatNumber.replace(/[\s.-]/g, "").toUpperCase();
}

/**
 * An earlier confirmation that `vatNumber` was VIES-valid (see VIES UNAVAILABLE in the header): first
 * an earlier фактура OF THE SAME ORGANIZATION whose own VIES answer for the number was `valid`, then
 * Stripe's verification of the customer's tax id. Scoped to `orgId` on purpose: this runs as the
 * service role, and the reference it returns is kept on this organization's row, which its members can
 * read, so another organization's фактура must never be named there. Stripe is asked through `stripe`
 * so a test can stand in for it.
 */
export async function lookupPriorVies(
	orgId: string,
	vatNumber: string,
	stripeCustomerId: string | null,
	stripe?: Pick<Stripe, "customers">,
): Promise<FacturaViesPrior | null> {
	const wanted = comparableVatNumber(vatNumber);
	try {
		const [row] = await getServiceDb()
			.select({ number: factura.number, evidence: factura.viesEvidence })
			.from(factura)
			.where(
				and(
					eq(factura.organizationId, orgId),
					eq(factura.kind, "invoice"),
					sql`${factura.viesEvidence}->>'verdict' = 'valid'`,
					sql`upper(regexp_replace(${factura.viesEvidence}->>'vatNumber', '[[:space:].-]', '', 'g')) = ${wanted}`,
				),
			)
			.orderBy(desc(factura.createdAt))
			.limit(1);
		if (row?.evidence) {
			return {
				source: "factura",
				reference: row.number,
				checkedAt: row.evidence.checkedAt,
				requestIdentifier: row.evidence.requestIdentifier,
			};
		}
		if (!stripeCustomerId) return null;
		const ids = await (stripe ?? getStripe()).customers.listTaxIds(stripeCustomerId, { limit: 100 });
		const verified = ids.data.find(
			(t) => comparableVatNumber(t.value) === wanted && t.verification?.status === "verified",
		);
		return verified ? { source: "stripe_tax_id", reference: verified.id, checkedAt: null, requestIdentifier: null } : null;
	} catch (err) {
		log.error("[factura] prior VIES confirmation lookup failed", { err });
		return null;
	}
}

/** The Stripe customer id of an invoice, whether expanded or not. */
function customerIdOf(inv: Pick<FacturaSource, "customer">): string | null {
	const c = inv.customer;
	if (!c) return null;
	return typeof c === "string" ? c : c.id;
}

/** The production dependencies. */
const defaultDeps: IssueDeps = {
	store: dbFacturaStore,
	pdfStorage: storage,
	rateLookup: ecbEurRate,
	render: renderFacturaPdf,
	supplier: supplierVatProfile(),
	payments: (id) => stripePaymentLookup(getStripe())(id),
	vies: (country, vatNumber) => checkVatNumber(country, vatNumber),
	priorVies: (orgId, vatNumber, customerId) => lookupPriorVies(orgId, vatNumber, customerId),
	eshopNumber: () => eshopNumber(),
	now: () => new Date(),
};

/** A date as YYYY-MM-DD in Sofia, where the supplier is established. */
export function sofiaDay(d: Date): string {
	// en-CA formats as YYYY-MM-DD.
	return new Intl.DateTimeFormat("en-CA", {
		timeZone: "Europe/Sofia",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(d);
}

/** Lower-case hex SHA-256 of `bytes`. */
function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** A failed outcome. */
function fail(reason: FacturaFailure, detail: string): FacturaOutcome {
	return { ok: false, reason, detail };
}

/**
 * Where an issued row's PDF is stored: per Stripe invoice for a фактура, per refund for a credit
 * note, and per number for a manual document (which names no Stripe invoice and may name no
 * organization: the `factura_source_link` CHECK guarantees a Stripe row has both).
 */
export function facturaPdfKey(
	row: Pick<Factura, "organizationId" | "stripeInvoiceId" | "stripeRefundId" | "number">,
): string {
	if (!row.stripeInvoiceId || !row.organizationId) return manualFacturaPdfKey(row.number);
	return row.stripeRefundId
		? creditNotePdfKey(row.organizationId, row.stripeInvoiceId, row.stripeRefundId)
		: invoicePdfKey(row.organizationId, row.stripeInvoiceId);
}

/**
 * The PDF of an issued row (a фактура or a credit note): the stored one, checked against its
 * SHA-256, or, when none is stored yet, rendered from the snapshot, stored and attached. Shared by
 * the credit-note issuer and the sweeper (#7369).
 */
export async function documentFor(
	row: Factura,
	deps: {
		store: Pick<FacturaStore, "attachPdf">;
		pdfStorage: FacturaPdfStorage;
		render: IssueDeps["render"];
		/** Runs once per document, for the call that attached its PDF (`OnPdfAttached`). */
		onAttached?: OnPdfAttached;
	},
): Promise<FacturaOutcome> {
	const issued = (pdfKey: string, pdf: Uint8Array): FacturaOutcome => ({
		ok: true,
		factura: {
			number: row.number,
			currency: row.snapshot.currency.toLowerCase(),
			vatGround: row.snapshot.noVatGround ?? "",
			pdfKey,
			pdf,
		},
	});
	if (row.pdfKey && row.pdfSha256) {
		const stored = await deps.pdfStorage.get(INVOICE_PDF_BUCKET, row.pdfKey).catch(() => null);
		if (stored && sha256(stored) === row.pdfSha256) return issued(row.pdfKey, stored);
		if (stored) {
			return fail("pdf_integrity", `the stored PDF of фактура ${row.number} does not match its recorded SHA-256`);
		}
		// Missing from storage: re-render. The render is reproducible, so the hash must match.
		const again = await deps.render(row.snapshot);
		if (sha256(again) !== row.pdfSha256) {
			return fail("pdf_integrity", `фактура ${row.number}'s PDF is missing and its re-render does not match the recorded SHA-256`);
		}
		await deps.pdfStorage.put(INVOICE_PDF_BUCKET, row.pdfKey, again, "application/pdf");
		return issued(row.pdfKey, again);
	}
	try {
		const pdf = await deps.render(row.snapshot);
		const key = facturaPdfKey(row);
		await deps.pdfStorage.put(INVOICE_PDF_BUCKET, key, pdf, "application/pdf");
		const attachedNow = await deps.store.attachPdf(row.id, key, sha256(pdf));
		if (attachedNow && deps.onAttached) {
			await deps.onAttached(row, pdf).catch((err: unknown) => {
				log.error("[factura] after-attach step failed", { err, number: row.number });
			});
		}
		return issued(key, pdf);
	} catch (err) {
		log.error("[factura] PDF render or store failed", { err, number: row.number });
		return fail(
			"pdf_failed",
			`фактура ${row.number} is issued but its PDF could not be rendered or stored; replay the event to render it from the snapshot`,
		);
	}
}

/** The registered supplier's additions to a фактура, decided before a number is taken. */
interface RegisteredDecision {
	registered: Omit<RegisteredInputs, "eshop">;
	payment: PaymentFacts | null;
	eshopNumber: string | null;
	vies: FacturaViesEvidence | null;
}

/** The buyer's tax id that may carry the reverse charge: an `eu_vat` one first, else the first given. */
function buyerVatNumber(inv: FacturaSource): string | null {
	const ids = (inv.customer_tax_ids ?? []).filter((t) => Boolean(t.value?.trim()));
	const vat = ids.find((t) => t.type === "eu_vat") ?? ids[0];
	return vat?.value?.trim() ?? null;
}

/** VIES's answer as the evidence kept on the row (and, for a re-check, on the invoice row: sweeper.ts). */
export function viesEvidence(country: string, vatNumber: string, r: ViesResult): FacturaViesEvidence {
	return {
		country,
		vatNumber,
		verdict: r.status,
		checkedAt: r.status === "unavailable" ? null : r.checkedAt.toISOString(),
		requestIdentifier: r.status === "valid" ? r.requestIdentifier : null,
		name: r.status === "valid" ? r.name : null,
		reason: r.status === "unavailable" ? r.reason : null,
	};
}

/** True when the invoice was paid with money (by card), so the чл. 52о data is owed. */
function paidByCard(inv: FacturaSource): boolean {
	return (inv.amount_paid ?? inv.total) > 0;
}

/**
 * The checks of a supplier registered on `day`, in the order that spends nothing first: the buyer's
 * treatment and the tax Stripe charged (pure), the e-shop number (config), then the two calls out:
 * VIES for a reverse charge, and Stripe for the payment. A failure takes no number.
 */
async function decideRegistered(
	inv: FacturaSource & { id: string },
	orgId: string,
	day: string,
	deps: IssueDeps,
): Promise<{ ok: true; decision: RegisteredDecision } | { ok: false; outcome: FacturaOutcome }> {
	const supplier = supplierFactsOn(deps.supplier, day);
	const vatNumber = buyerVatNumber(inv);
	const business = vatNumber !== null;
	const missing = missingRecipientDetails(inv, { consumer: !business });
	if (missing.length) {
		const what = `the recipient's ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} missing (Art. 114(1))`;
		return { ok: false, outcome: fail("recipient_incomplete", what) };
	}
	const country = (inv.customer_address?.country ?? "").trim().toUpperCase();
	const decided = decideStripeVatTreatment(supplier, { country, vatNumber, business });
	if (!decided.ok) return { ok: false, outcome: fail("no_vat_treatment", decided.detail) };
	const vat: VatTreatment = decided.vat;

	const stripeTax = stripeTaxMinor(inv);
	const net = inv.total_excluding_tax ?? inv.total;
	const expected = vatAmountMinor(net, vat.ratePercent);
	const lineCount = Math.max(1, inv.lines?.data.length ?? 1);
	if (!vatMatches(stripeTax, expected, vat.ratePercent, lineCount)) {
		return {
			ok: false,
			outcome: fail(
				"vat_mismatch",
				`Stripe charged ${stripeTax} in tax on a net of ${net}, but the ${vat.treatment} treatment owes ${expected} (${vat.ratePercent}%)`,
			),
		};
	}

	const card = paidByCard(inv);
	const shop = card ? deps.eshopNumber() : null;
	if (card && !shop) {
		return {
			ok: false,
			outcome: fail(
				"no_eshop_number",
				"a card payment needs the Наредба Н-18 чл. 52о data, and no NRA e-shop number is configured (NRA_ESHOP_NUMBER)",
			),
		};
	}

	let evidence: FacturaViesEvidence | null = null;
	if (vat.treatment === "eu_reverse_charge" && vatNumber) {
		const answer = await deps.vies(country, vatNumber);
		evidence = viesEvidence(country, vatNumber, answer);
		if (answer.status === "invalid") {
			return {
				ok: false,
				outcome: fail("vies_invalid", `VIES says ${vatNumber} is not a valid VAT number, so the reverse charge does not apply`),
			};
		}
		if (answer.status === "unavailable") {
			const prior = await deps.priorVies(orgId, vatNumber, customerIdOf(inv));
			if (!prior) {
				return {
					ok: false,
					outcome: fail(
						"vies_unavailable",
						`VIES gave no answer for ${vatNumber} (${answer.reason}) and the number was never confirmed valid before, so the reverse-charge фактура is held; the sweeper asks VIES again`,
					),
				};
			}
			evidence = { ...evidence, prior };
		}
	}

	let payment: PaymentFacts | null = null;
	if (card) {
		try {
			payment = await deps.payments(inv.id);
		} catch (err) {
			log.error("[factura] payment lookup failed", { err, invoice: inv.id });
			payment = null;
		}
		if (!payment) {
			return {
				ok: false,
				outcome: fail("no_payment_reference", "Stripe gave no paid payment for the invoice, so the чл. 52о transaction reference is unknown"),
			};
		}
	}
	const supplierVatNumber = supplier.vatNumber ?? "";
	return {
		ok: true,
		decision: { registered: { vat, supplierVatNumber, vatMinor: stripeTax }, payment, eshopNumber: shop, vies: evidence },
	};
}

/** Issues (or finds) the фактура and its PDF. The body of `requestFactura`, after the dedupe. */
async function issueFor(inv: FacturaSource & { id: string }, orgId: string, deps: IssueDeps): Promise<FacturaOutcome> {
	const paidAt = inv.status_transitions?.paid_at ? new Date(inv.status_transitions.paid_at * 1000) : deps.now();
	const chargeableDate = sofiaDay(paidAt);
	const registered = registeredOn(deps.supplier, chargeableDate);

	let ground: string | null = null;
	if (!registered) {
		const missing = missingRecipientDetails(inv);
		if (missing.length) {
			return fail(
				"recipient_incomplete",
				`the recipient's ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} missing (Art. 114(1))`,
			);
		}
		ground = noVatGround({ vatRegistered: false });
		if (!ground) return fail("no_ground_ruling", "no ground is ruled for an unregistered supplier");
		if (vatCharged(inv)) {
			return fail(
				"vat_charged",
				`the Stripe invoice carries tax, but the payment (${chargeableDate}) predates the supplier's VAT registration (Art. 113(9))`,
			);
		}
	}

	let existing: Factura | null;
	try {
		existing = await deps.store.findIssued(inv.id);
	} catch (err) {
		log.error("[factura] lookup failed", { err, invoice: inv.id });
		return fail("store_failed", "the фактура store could not be read");
	}
	if (existing) return documentFor(existing, deps);

	let decision: RegisteredDecision | null = null;
	if (registered) {
		const decided = await decideRegistered(inv, orgId, chargeableDate, deps);
		if (!decided.ok) return decided.outcome;
		decision = decided.decision;
	}

	let rate: EurRate | null = null;
	if (inv.currency.toLowerCase() !== "eur") {
		rate = await deps.rateLookup(inv.currency, paidAt);
		if (!rate) {
			return fail(
				"no_rate",
				`no ECB reference rate for ${inv.currency.toUpperCase()} on ${chargeableDate} (Art. 114(5) needs the EUR equivalent)`,
			);
		}
	}
	const issueDate = sofiaDay(deps.now());
	const orderNumber = orderNumberOf(inv);

	let eshop: FacturaEshopDocument | null = null;
	if (decision?.payment && decision.eshopNumber) {
		const totalEurMinor = rate ? toEurMinor(inv.total, inv.currency, rate) : inv.total;
		const discount = discountMinor(inv);
		eshop = buildEshopDocument({
			eshopNumber: decision.eshopNumber,
			orderNumber,
			payment: decision.payment,
			paidAt,
			totalEurMinor,
			discountEurMinor: rate ? toEurMinor(discount, inv.currency, rate) : discount,
		});
	}

	let row: Factura | null;
	try {
		row = await deps.store.issue((number) => ({
			organizationId: orgId,
			number,
			kind: "invoice",
			stripeInvoiceId: inv.id,
			issueDate,
			chargeableDate,
			...(eshop && decision?.payment
				? {
						orderNumber,
						transactionReference: decision.payment.transactionReference,
						paymentMethod: decision.payment.methodType,
					}
				: {}),
			viesEvidence: decision?.vies ?? null,
			snapshot: buildFacturaSnapshot(inv, {
				number,
				issueDate,
				chargeableDate,
				noVatGround: ground ?? "",
				eurRate: rate,
				...(decision ? { registered: { ...decision.registered, eshop } } : {}),
			}),
		}));
		row ??= await deps.store.findIssued(inv.id);
	} catch (err) {
		log.error("[factura] issue failed", { err, invoice: inv.id });
		return fail("store_failed", "the number and document could not be saved; nothing was issued");
	}
	if (!row || !isLegalInvoiceNumber(row.number)) {
		return fail("store_failed", "the issued фактура could not be read back");
	}
	return documentFor(row, deps);
}

// Dedupe concurrent issue+render for the same invoice within a process. The database is the real
// guard (the unique key); this only saves a second render.
const inflight = new Map<string, Promise<FacturaOutcome>>();

/**
 * The фактура of a paid Stripe invoice for organization `orgId`: issued now, or found when it was
 * issued before. Never throws; a failure names its reason. `deps` replaces the database, storage,
 * rate source, renderer, supplier status or clock in tests.
 */
export async function requestFactura(
	inv: FacturaSource,
	orgId: string,
	deps: Partial<IssueDeps> = {},
): Promise<FacturaOutcome> {
	if (!issuesFacturi()) {
		return fail("not_supplier", "this instance is not Alethia's hosted instance, so it issues no фактура");
	}
	const invoiceId = inv.id;
	if (!invoiceId) return fail("no_invoice_id", "the Stripe invoice has no id");
	const all: IssueDeps = { ...defaultDeps, ...deps };
	const cached = inflight.get(invoiceId);
	if (cached) return cached;
	const task = issueFor({ ...inv, id: invoiceId }, orgId, all).catch((err: unknown) => {
		log.error("[factura] unexpected failure", { err, invoice: invoiceId });
		return fail("store_failed", "the фактура could not be issued");
	});
	inflight.set(invoiceId, task);
	void task.finally(() => inflight.delete(invoiceId));
	return task;
}

/**
 * The фактура already issued for a Stripe invoice, with its PDF, or null. For the receipt email,
 * which runs after the invoice mirror has issued it and must never issue one itself.
 */
export async function issuedFacturaFor(
	stripeInvoiceId: string,
	deps: Partial<IssueDeps> = {},
): Promise<IssuedFactura | null> {
	const all: IssueDeps = { ...defaultDeps, ...deps };
	try {
		const row = await all.store.findIssued(stripeInvoiceId);
		if (!row) return null;
		const outcome = await documentFor(row, all);
		return outcome.ok ? outcome.factura : null;
	} catch (err) {
		log.error("[factura] lookup for the receipt failed", { err, invoice: stripeInvoiceId });
		return null;
	}
}
