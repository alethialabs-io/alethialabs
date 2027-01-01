// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The mirror + typed reads for locally-owned invoices. Stripe remains the payment rail,
// but every invoice for which money actually moved is mirrored into our `invoice` table
// by the Stripe webhook (mirrorPaidInvoice). The stored document + number come from the invoice
// document port (lib/billing/invoice-documents.ts, #7972). On Alethia's hosted instance that is the
// Bulgarian фактура (lib/billing/factura/register.ts, #7368), kept in object storage so the billing
// UI owns the document and never hits the Stripe API at page load. Idempotent on
// stripe_invoice_id, so a replay converges to one row.
//
// Where the port issues documents, there is no fallback to Stripe's PDF, number or hosted page. A
// Stripe invoice does not satisfy Art. 114(1) of the VAT Act (docs/legal/TAX_MARKET_PRECONDITIONS.md
// §2.4), so filing it as "the invoice" would present a non-compliant document as one. When no
// document exists — the recipient's details are incomplete, no EUR rate could be had, the store or
// the PDF failed — the row is written PENDING (factura_status 'pending'; number, pdfKey and
// hostedInvoiceUrl null, so neither the list nor the PDF route has a document to show) and the
// operator is alerted with the deadline the port reports (Art. 113(4) gives five days).

import type Stripe from "stripe";
import { and, desc, eq, gte, inArray, lte } from "drizzle-orm";
import { type IssueOutcome, NOT_ISSUED_HERE, type PaidInvoiceSource } from "@alethia/billing-api";
// Registers the hosted фактура implementation of the port on Alethia's hosted instance (see that file
// for why each caller imports it).
import "@/lib/billing/factura/register";
import { getInvoiceDocuments } from "@/lib/billing/invoice-documents";
import { alertOperator } from "@/lib/billing/operator-alert";
import { scheduleShadowExperiment } from "@/lib/billing/shadow/schedule";
import { type InvoiceDisplayStatus, isLocalInvoiceStatus } from "@/lib/billing/invoice-status";
import { getServiceDb } from "@/lib/db";
import { type Invoice, invoice } from "@/lib/db/schema";
import { ownInvoiceScope } from "@/lib/billing/invoice-scope";
import type { InvoiceStatus } from "@/lib/db/schema/enums";

/** The Stripe customer id off an invoice (string ref or expanded object), or null. */
function customerIdOf(inv: Stripe.Invoice): string | null {
	const c = inv.customer;
	if (!c) return null;
	return typeof c === "string" ? c : c.id;
}

/** epoch seconds → Date, or null. */
function toDate(epochSeconds: number | null | undefined): Date | null {
	return epochSeconds ? new Date(epochSeconds * 1000) : null;
}

/**
 * The service period a Stripe invoice bills for: from the earliest line's period start to the latest
 * line's period end — the period the фактура prints on each line.
 *
 * NOT the invoice's own `period_start`/`period_end`. Those describe the window in which USAGE was
 * collected for the invoice, and for a subscription's FIRST invoice (billed in advance at creation)
 * they are the same instant — the list read "2 Dec 2026 – 2 Dec 2026" beside a фактура whose line said
 * 02.12.2026 – 02.01.2027. A line whose period is empty (start not before end) states no period and is
 * skipped; the invoice's own pair is the fallback only when it is a real span; with neither, the
 * period is unknown (null) and the list shows the paid month.
 */
export function servicePeriodOf(inv: Stripe.Invoice): { start: Date; end: Date } | null {
	let start: number | null = null;
	let end: number | null = null;
	for (const line of inv.lines?.data ?? []) {
		const p = line.period;
		if (!p || !(p.start < p.end)) continue;
		start = start === null ? p.start : Math.min(start, p.start);
		end = end === null ? p.end : Math.max(end, p.end);
	}
	if (start === null || end === null) {
		if (!(inv.period_start < inv.period_end)) return null;
		start = inv.period_start;
		end = inv.period_end;
	}
	return { start: new Date(start * 1000), end: new Date(end * 1000) };
}

/**
 * Tells the operator that a paid invoice has no compliant фактура yet, with the reason, the date
 * Art. 113(4) runs out (the port's `dueBy`), and the remedy. The subject is the Stripe customer (the
 * alert rules know no invoice subject), and the summary names the invoice so two of one customer's
 * stay distinguishable.
 */
async function alertFacturaPending(
	inv: Stripe.Invoice,
	orgId: string,
	failure: Extract<IssueOutcome, { ok: false }>,
): Promise<void> {
	const deadline = failure.dueBy ? ` Art. 113(4) ЗДДС deadline: ${failure.dueBy.toISOString().slice(0, 10)}.` : "";
	await alertOperator({
		title: "A paid invoice has no Bulgarian фактура",
		subject: { type: "stripe_customer", id: customerIdOf(inv) ?? inv.id ?? orgId },
		summary:
			`Stripe invoice ${inv.id} (organization ${orgId}) was paid but no compliant фактура was ` +
			`issued: ${failure.reason} — ${failure.detail}. The invoice is recorded as pending and no ` +
			`document is shown to the customer. Fix the cause, then replay its invoice.paid event ` +
			`(break-glass replay_webhook).${deadline}`,
	});
}

/**
 * Mirrors a paid Stripe invoice into the local table for `orgId`, with the port's document as its
 * number and document (issued on the first delivery, found again on a replay). Idempotent on
 * stripe_invoice_id — a replayed webhook (or a later status change) upserts the one row. Only ever called once payment has actually succeeded, so the local
 * table never holds never-paid draft/void artifacts. With no compliant фактура the row is written
 * pending (no number, no document) and the operator is alerted; a replay that then succeeds fills
 * them in, and one that fails again never erases a фактура an earlier attempt stored.
 */
export async function mirrorPaidInvoice(
	inv: Stripe.Invoice,
	orgId: string,
): Promise<void> {
	if (!inv.id) return;
	const paidAt = toDate(inv.status_transitions?.paid_at) ?? new Date();
	const source: PaidInvoiceSource = {
		provider: "stripe",
		providerInvoiceId: inv.id,
		organizationId: orgId,
		paidAt,
		currency: inv.currency,
		totalMinor: inv.total,
		raw: inv,
	};
	const outcome = await getInvoiceDocuments().issueForPaidInvoice(source);
	// The shadow experiment (lib/billing/shadow/, ALETHIA_HOSTED_SHADOW=1): fire-and-forget after the port
	// in effect issued; it never waits, never throws and never changes anything below. A no-op without a
	// shadow candidate.
	if (outcome.ok) scheduleShadowExperiment(source);
	// An instance that issues no documents (the community default) owes none: the row is mirrored
	// with no фактура status (NULL), which neither the sweeper retries nor anything alerts on.
	const notSupplier = !outcome.ok && outcome.reason === NOT_ISSUED_HERE;
	if (!outcome.ok && !notSupplier) await alertFacturaPending(inv, orgId, outcome);
	const factura = outcome.ok ? outcome.document : null;
	// The document fields come ONLY from a compliant фактура. Stripe's hosted page is kept beside it
	// as the payment receipt, never on its own: the PDF route redirects to it when there is no stored
	// PDF, which would serve Stripe's document as the invoice.
	const document: Pick<
		typeof invoice.$inferInsert,
		"number" | "pdfKey" | "hostedInvoiceUrl" | "facturaStatus"
	> | null = factura
		? {
				number: factura.number,
				pdfKey: factura.pdfKey,
				hostedInvoiceUrl: inv.hosted_invoice_url ?? null,
				facturaStatus: "issued",
			}
		: null;
	const period = servicePeriodOf(inv);
	const values: typeof invoice.$inferInsert = {
		organizationId: orgId,
		stripeInvoiceId: inv.id,
		stripeCustomerId: customerIdOf(inv),
		number: document?.number ?? null,
		status: "paid",
		amountTotal: inv.total,
		currency: inv.currency,
		periodStart: period?.start ?? null,
		periodEnd: period?.end ?? null,
		description: inv.lines?.data[0]?.description ?? inv.description ?? null,
		pdfKey: document?.pdfKey ?? null,
		hostedInvoiceUrl: document?.hostedInvoiceUrl ?? null,
		facturaStatus: document ? "issued" : notSupplier ? null : "pending",
		paidAt,
		updatedAt: new Date(),
	};
	await getServiceDb()
		.insert(invoice)
		.values(values)
		.onConflictDoUpdate({
			target: invoice.stripeInvoiceId,
			// What was paid is fixed once mirrored (#9138): a replay never rewrites the amount, the paid
			// time or the status. programmables.sql refuses the first two outright, and rewriting the
			// status to `paid` would undo a refund recorded since the first delivery.
			set: {
				// A replay re-derives the service period, which corrects a row mirrored before the
				// period was read off the lines (it held the first invoice's empty usage window).
				periodStart: values.periodStart,
				periodEnd: values.periodEnd,
				// Only a compliant фактура writes the document fields, so a failed retry never
				// erases one an earlier attempt stored.
				...(document ?? {}),
				updatedAt: values.updatedAt,
			},
		});
}

/**
 * The statuses a mirrored invoice may move to each status FROM (#9138). Forward only: paid → refunded
 * → void, or paid → void. `invoice_immutable()` in programmables.sql refuses every other transition,
 * for every role; this map keeps `setInvoiceStatus` from asking for one.
 */
const INVOICE_STATUS_FROM: Readonly<Record<InvoiceStatus, readonly InvoiceStatus[]>> = {
	paid: [],
	refunded: ["paid"],
	void: ["paid", "refunded"],
};

/**
 * Flips a mirrored invoice's status (e.g. → `refunded` on a charge refund, → `void` if a
 * paid invoice is later voided). No-op if we never mirrored the invoice (e.g. it was never
 * paid), if it already holds `status`, or if `status` would move it backwards (a late refund event
 * for an invoice already voided). Idempotent. The database records each change in
 * `invoice_status_event`.
 */
export async function setInvoiceStatus(
	stripeInvoiceId: string,
	status: InvoiceStatus,
): Promise<void> {
	const from = INVOICE_STATUS_FROM[status];
	if (from.length === 0) return;
	await getServiceDb()
		.update(invoice)
		.set({ status, updatedAt: new Date() })
		.where(and(eq(invoice.stripeInvoiceId, stripeInvoiceId), inArray(invoice.status, [...from])));
}

/** Filters for the invoices list (all optional; combined with AND). */
export interface InvoiceListFilters {
	/** Displayed statuses; `open`/`overdue` are Paddle-only and match no row of this table. */
	status?: InvoiceDisplayStatus[];
	/** ISO date — only invoices paid on/after this instant. */
	paidFrom?: string;
	/** ISO date — only invoices paid on/before this instant. */
	paidTo?: string;
	limit?: number;
}

/**
 * Lists an org's mirrored invoices, newest paid first, applying the optional filters.
 * Org-scoped by the caller passing the resolved actor.orgId (never user input).
 */
export async function listOrgInvoices(
	orgId: string,
	filters: InvoiceListFilters = {},
): Promise<Invoice[]> {
	const where = [ownInvoiceScope(orgId)];
	if (filters.status?.length) {
		const stored = filters.status.filter(isLocalInvoiceStatus);
		if (stored.length === 0) return [];
		where.push(inArray(invoice.status, stored));
	}
	if (filters.paidFrom) where.push(gte(invoice.paidAt, new Date(filters.paidFrom)));
	if (filters.paidTo) where.push(lte(invoice.paidAt, new Date(filters.paidTo)));
	return getServiceDb()
		.select()
		.from(invoice)
		.where(and(...where))
		.orderBy(desc(invoice.paidAt))
		.limit(filters.limit ?? 200);
}

/** Loads one invoice, scoped to the org (returns null when it isn't the org's). */
export async function getOrgInvoice(
	orgId: string,
	id: string,
): Promise<Invoice | null> {
	const [row] = await getServiceDb()
		.select()
		.from(invoice)
		.where(and(eq(invoice.id, id), ownInvoiceScope(orgId)))
		.limit(1);
	return row ?? null;
}
