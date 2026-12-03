// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The in-tree фактура module as the hosted implementation of `InvoiceDocumentPort` (#7972, design
// PR 2). The four callers (the Stripe webhook's invoice mirror and refund paths, the receipt email,
// and the reconcile loop's sweep) call the port, never this directory. This file adapts the issuer,
// the credit-note issuer and the sweeper to the port's shape and registers them when the instance
// is Alethia's hosted one, so production behaves exactly as before. The hosted check is made on each
// call (see `hostedInvoiceDocuments`).
//
// Importing this module registers the port. Each caller imports it for that side effect, because a
// bundled chunk holds its own copy of the registry module (lib/enterprise.ts states the same about
// the edition): a registration made once at boot would not reach a route chunk's copy. When the
// hosted package moves out of the tree (design PR 5), those imports and this directory go.
//
// Off the hosted instance every call is answered by the community default from
// lib/billing/invoice-documents.ts. Each adapted function also keeps its own `issuesFacturi()`
// gate, so even a call that reached the фактура module by mistake issues nothing.

import { createHash } from "node:crypto";
import {
	type InvoiceDocument,
	type InvoiceDocumentPort,
	type IssueOutcome,
	NOT_ISSUED_HERE,
	type PaidInvoiceSource,
	type RefundSource,
	type SweepResult,
} from "@alethia/billing-api";
import type Stripe from "stripe";
import { communityInvoiceDocuments, registerBuiltInInvoiceDocuments } from "@/lib/billing/invoice-documents";
import { getStripe } from "@/lib/billing/stripe";
import type { FacturaSource } from "./checks";
import { issueCreditNoteForRefund, issueCreditNotesForCharge } from "./credit-note";
import { type IssuedFactura, issuedFacturaFor, issuesFacturi, requestFactura } from "./issue";
import { FACTURA_DEADLINE_DAYS, runFacturaSweep } from "./sweeper";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whether `raw` is a Stripe object of the given `object` type (Stripe sets the field on every object). */
function isStripeObject(raw: unknown, type: string): raw is { object: string } {
	return typeof raw === "object" && raw !== null && "object" in raw && raw.object === type;
}

/** Narrows the port's provider invoice to the Stripe invoice the issuer reads. */
function isStripeInvoice(raw: unknown): raw is FacturaSource {
	return isStripeObject(raw, "invoice");
}

/** Narrows the port's provider object to a Stripe charge. */
function isStripeCharge(raw: unknown): raw is Stripe.Charge {
	return isStripeObject(raw, "charge");
}

/** Narrows the port's provider object to a Stripe refund. */
function isStripeRefund(raw: unknown): raw is Stripe.Refund {
	return isStripeObject(raw, "refund");
}

/** Lower-case hex SHA-256 of `bytes`. */
function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** An issued фактура as the port's document: the receipt downloads it as `Invoice-<number>.pdf`. */
function asDocument(issued: IssuedFactura): InvoiceDocument & { pdf: Uint8Array } {
	return {
		number: issued.number,
		pdfKey: issued.pdfKey,
		pdfSha256: sha256(issued.pdf),
		fileName: `Invoice-${issued.number}.pdf`,
		pdf: issued.pdf,
	};
}

/**
 * Issues the фактура of a paid Stripe invoice. A failure carries the Art. 113(4) deadline (five days
 * from payment) for the operator alert; "not the supplier" is the community answer, with no deadline.
 */
async function issueForPaidInvoice(src: PaidInvoiceSource): Promise<IssueOutcome> {
	if (!isStripeInvoice(src.raw)) {
		return { ok: false, reason: "no_invoice_id", detail: "the paid invoice is not a Stripe invoice", dueBy: null };
	}
	const outcome = await requestFactura(src.raw, src.organizationId);
	if (outcome.ok) return { ok: true, document: asDocument(outcome.factura) };
	if (outcome.reason === "not_supplier") {
		return { ok: false, reason: NOT_ISSUED_HERE, detail: outcome.detail, dueBy: null };
	}
	return {
		ok: false,
		reason: outcome.reason,
		detail: outcome.detail,
		dueBy: new Date(src.paidAt.getTime() + FACTURA_DEADLINE_DAYS * DAY_MS),
	};
}

/**
 * Issues the credit notes a refund event owes: every succeeded refund of the charge for
 * `charge.refunded` (no refund id), or the one refund for `charge.refund.updated`. Throws on a
 * failure a redelivery can fix, so the webhook fails and Stripe retries.
 */
async function issueForRefund(refund: RefundSource): Promise<void> {
	if (refund.providerRefundId !== undefined) {
		if (isStripeRefund(refund.raw)) await issueCreditNoteForRefund(refund.raw, getStripe());
		return;
	}
	if (isStripeCharge(refund.raw)) await issueCreditNotesForCharge(refund.raw, getStripe());
}

/** The фактура already issued for a Stripe invoice, with its PDF, or null. Never issues one. */
async function issuedFor(providerInvoiceId: string): Promise<(InvoiceDocument & { pdf: Uint8Array }) | null> {
	const issued = await issuedFacturaFor(providerInvoiceId);
	return issued ? asDocument(issued) : null;
}

/** One sweep pass: the фактури it retried, and the operator pages it raised. */
async function sweep(now: Date): Promise<SweepResult> {
	const report = await runFacturaSweep(now);
	return { retried: report.retried, paged: report.alerted + report.viesInvalid };
}

/** The in-tree фактура module as an `InvoiceDocumentPort`. */
export const facturaInvoiceDocuments: InvoiceDocumentPort = {
	issueForPaidInvoice,
	issueForRefund,
	issuedFor,
	sweep,
};

/** The фактура module on Alethia's hosted instance, the community default everywhere else. */
function forThisInstance(): InvoiceDocumentPort {
	return issuesFacturi() ? facturaInvoiceDocuments : communityInvoiceDocuments;
}

/**
 * The port this module registers. It decides per call, not at import, whether this is Alethia's
 * hosted instance (`deploymentMode() === "hosted"`): the фактура module answers there, and the
 * community default everywhere else. Reading the deployment mode at import time would make every
 * module that imports a caller depend on the configuration at load.
 */
export const hostedInvoiceDocuments: InvoiceDocumentPort = {
	/** Issues through the фактура module on the hosted instance; the community answer elsewhere. */
	issueForPaidInvoice: (src) => forThisInstance().issueForPaidInvoice(src),
	/** Issues credit notes on the hosted instance; nothing elsewhere. */
	issueForRefund: (refund) => forThisInstance().issueForRefund(refund),
	/** The issued фактура on the hosted instance; null elsewhere. */
	issuedFor: (providerInvoiceId) => forThisInstance().issuedFor(providerInvoiceId),
	/** Sweeps owed фактури on the hosted instance; nothing elsewhere. */
	sweep: (now) => forThisInstance().sweep(now),
};

// The BUILT-IN slot: a private package installed by lib/hosted.ts outranks this whatever the load order.
registerBuiltInInvoiceDocuments(hostedInvoiceDocuments);
