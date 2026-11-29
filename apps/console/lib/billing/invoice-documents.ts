// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The console's one handle on the invoice document capability (`InvoiceDocumentPort` in
// @alethia/billing-api). A hosted package registers its implementation here; until one does,
// every caller gets the community default, which issues nothing. That default is the complete
// behaviour of a self-managed instance, not a degraded one: its customers are shown the payment
// provider's own invoice, and nothing about a document it never issued is worth an operator page.
//
// The four callers (#7972, design PR 2) read only this: the Stripe webhook's invoice mirror
// (lib/billing/invoices.ts) and refund paths (lib/billing/webhook-handler.ts), the receipt email
// (lib/email/billing-email.ts) and the reconcile loop's sweep (lib/reconcile/loop.ts). The in-tree
// фактура module registers a port (lib/billing/factura/register.ts) that answers through the фактура
// issuer on Alethia's hosted instance and through the default below everywhere else, deciding on each
// call. Each of those callers imports that module so the registration reaches its own bundle chunk.

import {
	type InvoiceDocumentPort,
	type IssueOutcome,
	NOT_ISSUED_HERE,
	type SweepResult,
} from "@alethia/billing-api";

/** The community default: no document is issued on this instance, and nothing is paged. */
export const communityInvoiceDocuments: InvoiceDocumentPort = {
	/** Answers that this instance issues no document, with no deadline and no alert. */
	async issueForPaidInvoice(): Promise<IssueOutcome> {
		return {
			ok: false,
			reason: NOT_ISSUED_HERE,
			detail: "this instance issues no invoice documents; the payment provider's invoice is the document",
			dueBy: null,
		};
	},
	/** Issues no credit note. */
	async issueForRefund(): Promise<void> {},
	/** There is never an issued document to return. */
	async issuedFor() {
		return null;
	},
	/** Nothing to retry and nothing to page. */
	async sweep(): Promise<SweepResult> {
		return { retried: 0, paged: 0 };
	},
};

// The registration lives on globalThis, not in a module variable (#8063). lib/hosted.ts registers the
// hosted package's port once, at boot, from instrumentation.ts, and a Next server bundles that hook and
// the route handlers that read the port into chunks that can each hold their own instance of this
// module. A module variable would leave the webhook's copy answering with the community default while
// the boot copy held the hosted port: issuing nothing, silently, on the instance that must issue.
declare global {
	var __alethiaInvoiceDocuments: InvoiceDocumentPort | null | undefined;
}

/**
 * Installs the hosted implementation of the port, replacing any earlier one. Passing null
 * uninstalls it, so the community default answers again.
 */
export function registerInvoiceDocuments(port: InvoiceDocumentPort | null): void {
	globalThis.__alethiaInvoiceDocuments = port;
}

/** The registered invoice document port, or the community default when none is registered. */
export function getInvoiceDocuments(): InvoiceDocumentPort {
	return globalThis.__alethiaInvoiceDocuments ?? communityInvoiceDocuments;
}
