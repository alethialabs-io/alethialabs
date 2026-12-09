// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Locally-mirrored invoices — Alethia's own record of every invoice for which money
// actually moved. Stripe stays the payment rail, but we mirror its finalized+paid
// invoices into this table (via the Stripe webhook) so the billing UI never has to hit
// the Stripe API at page load, never surfaces never-paid draft/void artifacts, and owns
// the invoice document (a self-hosted PDF in object storage, not Stripe's expiring
// hosted link). One row per Stripe invoice (stripe_invoice_id unique → idempotent
// mirror: a replayed webhook converges to the same row).
//
// A STATUTORY RECORD, RETAINED AND FIXED (#9138, Наредба Н-18 Прил. 29 т. 2). Every row is money that
// moved, so it is kept for the accounting period (Accountancy Act Art. 12) however long the
// organization lives, and what was paid is never rewritten. The model is the one Stripe itself uses:
// a finalized invoice is not edited, a correction is a credit note, and deleting a customer leaves its
// invoices in place, still naming the customer id. programmables.sql enforces it for every role:
//  - NO FOREIGN KEY TO organization, as `factura` (lib/db/schema/factura.ts): a cascade deleted these
//    rows with their organization and a restrict would block the organization's deletion, so the row
//    keeps the id as a plain value. An INSERT must still name an existing organization (a trigger),
//    which is the half of the foreign key that is about writing, not deleting.
//  - No DELETE or TRUNCATE.
//  - The money and identity columns (organization, Stripe ids, amount, currency, paid time) never
//    change; the recipient and tax snapshot and the фактура number are written once; a column added
//    later is fixed by default. What stays writable is the lifecycle the billing code drives: status,
//    the фактура bookkeeping, the document pointers and the service period.
//  - status only moves forward (paid → refunded → void), and every status a row ever held is written
//    to `invoice_status_event` in the same transaction, which is itself append-only.

import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	index,
	integer,
	jsonb,
	numeric,
	pgTable,
	text,
	timestamp,
	uuid,
} from "drizzle-orm/pg-core";
import type { FacturaViesEvidence } from "@/types/jsonb.types";
import { invoiceStatus, payerCapacity } from "./enums";

/**
 * Where the Bulgarian invoice of record (фактура, Art. 113 ЗДДС) for this payment stands. `pending`
 * means it is still owed (lib/billing/factura/issue.ts named why, and the operator was alerted); a
 * replay of the Stripe event retries it. `issued` means the document exists (the `factura` row);
 * `failed` means retries stopped and an operator must act. NULL on rows mirrored before the
 * фактура pipeline existed, and on every row of a self-managed instance, which issues no фактура.
 */
export const FACTURA_STATUSES = ["pending", "issued", "failed"] as const;

/** One of `FACTURA_STATUSES`. */
export type FacturaStatus = (typeof FACTURA_STATUSES)[number];

/** `'a', 'b', …` for a CHECK constraint's IN list, from a closed list of literals declared here. */
function sqlList(values: readonly string[]): string {
	return values.map((v) => `'${v}'`).join(", ");
}

export const invoice = pgTable("invoice", {
	id: uuid().primaryKey().defaultRandom(),
	/**
	 * The organization billed. Deliberately not a foreign key (see the header): the row outlives the
	 * organization, and an INSERT is checked against `organization` by a trigger instead.
	 */
	organizationId: uuid().notNull(),
	// Stripe's invoice id — the idempotency / mirror key. Unique so a replayed webhook
	// (Stripe retries deliveries) upserts the one row rather than duplicating it.
	stripeInvoiceId: text().notNull().unique(),
	stripeCustomerId: text(),
	// Stripe's finalized human-facing number (e.g. "OQDLWV3B-0031") — kept so our record
	// matches the PDF document. Null only for the rare invoice Stripe never numbered.
	number: text(),
	status: invoiceStatus().notNull(),
	// Total in the smallest currency unit (cents) + the ISO currency code.
	amountTotal: integer().notNull(),
	currency: text().notNull(),
	// Billing window this invoice covers (from the line-item period), for the UI's
	// "billing period" column + period filter.
	periodStart: timestamp({ withTimezone: true }),
	periodEnd: timestamp({ withTimezone: true }),
	description: text(),
	// Our self-hosted PDF: object-storage key (see lib/storage/invoice-pdf.ts). Null if
	// the PDF couldn't be captured; hostedInvoiceUrl is the Stripe fallback link.
	pdfKey: text(),
	hostedInvoiceUrl: text(),
	// When the invoice was actually paid (Stripe's status_transitions.paid_at), the
	// primary sort/display date. createdAt is our mirror-insert time.
	paidAt: timestamp({ withTimezone: true }),
	// ── Recipient and tax facts, SNAPSHOTTED at payment (#7321, Early Access) ──────
	// The turnover thresholds (BG place of supply, the EU EUR 10,000 distance-sales limit, the US
	// per-state counts) are sums over these columns, so each row records the payer as declared AT
	// THE TIME it paid, never joined from organization_billing later: a later change of country or
	// VAT status must not re-describe a past sale. All are NULL on rows mirrored before #7321.
	/** ISO 3166-1 alpha-2, upper-case. */
	customerCountry: text(),
	/** USPS two-letter state code, for a US customer. */
	customerState: text(),
	payerCapacity: payerCapacity(),
	/** Whether the customer had declared a VAT number when this invoice was paid. */
	vatIdGiven: boolean(),
	/** The invoice total converted to EUR, in euro cents (Art. 114(5) and the EUR thresholds). */
	amountEurMinor: integer(),
	/** The rate used for `amountEurMinor`: EUR per one unit of `currency`, exact (string). */
	eurRate: numeric({ precision: 18, scale: 8 }),
	/** Where `eurRate` came from and for which date, e.g. `BNB:2027-01-15` or `ECB:2027-01-15`. */
	eurRateSource: text(),
	facturaStatus: text().$type<FacturaStatus>(),
	/**
	 * When the фактура sweeper (lib/billing/factura/sweeper.ts) last told the operator this pending
	 * фактура is near its Art. 113(4) deadline. It alerts at most once a day per invoice.
	 */
	facturaAlertedAt: timestamp({ withTimezone: true }),
	/**
	 * VIES's answer when the фактура sweeper asked AGAIN about a reverse-charge buyer's VAT number,
	 * after the фактура was issued on an earlier confirmation because VIES gave no answer at payment
	 * (lib/billing/factura/issue.ts, VIES UNAVAILABLE; sweeper.ts step 2b). It lives here, not on the
	 * `factura` row, because an issued фактура is immutable. NULL until VIES answers `valid` or
	 * `invalid`, and on every row that needed no re-check.
	 */
	viesRecheck: jsonb().$type<FacturaViesEvidence>(),
	createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
	updatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
}, () => [
	check(
		"invoice_factura_status_known",
		sql.raw(`factura_status IS NULL OR factura_status IN (${sqlList(FACTURA_STATUSES)})`),
	),
	// A EUR amount is meaningless without the rate and source that produced it.
	check(
		"invoice_eur_amount_has_rate",
		sql`amount_eur_minor IS NULL OR (eur_rate IS NOT NULL AND eur_rate_source IS NOT NULL)`,
	),
]);

export type Invoice = typeof invoice.$inferSelect;
export type InvoiceInsert = typeof invoice.$inferInsert;

/**
 * Every status an `invoice` row has held, in order (#9138): one row when the invoice is mirrored
 * (`from_status` NULL) and one per later transition. Written ONLY by the triggers on `invoice` in
 * programmables.sql, inside the transaction that changed the status, so the history cannot disagree
 * with the row; append-only for every role, and read by the service role alone. `changed_by` is the
 * database role that made the change, which tells the webhook (the service role) from anything else.
 */
export const invoiceStatusEvent = pgTable(
	"invoice_status_event",
	{
		id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
		invoiceId: uuid()
			.notNull()
			.references(() => invoice.id, { onDelete: "restrict" }),
		/** NULL on the row written when the invoice was first mirrored. */
		fromStatus: invoiceStatus(),
		toStatus: invoiceStatus().notNull(),
		changedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
		changedBy: text().default(sql`session_user`).notNull(),
	},
	(t) => [
		index("invoice_status_event_invoice_idx").on(t.invoiceId, t.id),
		// A transition is a change; the first row has no predecessor.
		check(
			"invoice_status_event_is_a_change",
			sql`from_status IS NULL OR from_status <> to_status`,
		),
	],
);
