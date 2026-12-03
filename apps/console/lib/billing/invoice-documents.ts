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
// фактура module registers a BUILT-IN port (lib/billing/factura/register.ts) that answers through the
// фактура issuer on Alethia's hosted instance and through the default below everywhere else, deciding
// on each call. Each of those callers imports that module so the registration reaches its own bundle
// chunk. A port from the private package (lib/hosted.ts) outranks it; see TWO SLOTS below.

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
	var __alethiaBuiltInInvoiceDocuments: InvoiceDocumentPort | null | undefined;
	var __alethiaShadowInvoiceDocuments: ShadowInvoiceDocuments | null | undefined;
}

// TWO SLOTS, AND WHY ORDER CANNOT DECIDE (#7972). There used to be one slot, and the last writer won.
// lib/hosted.ts fills it at boot from the private package. lib/billing/factura/register.ts filled the
// SAME slot as an import side effect, and the modules that import it (the reconcile loop, the webhook,
// the receipt email) load after boot: the loop at once, the others on first use. So in a console-hosted
// process the package's port was replaced by the built-in one within seconds of a boot log that said
// "loaded (invoice documents: yes)". Precedence is now a property of the slot, not of load order:
// the hosted package's port, when installed, always answers; the built-in module's port answers only
// when no package is installed; the community default answers when neither is.

/** Which implementation answers `getInvoiceDocuments()` in this process. */
export type InvoiceDocumentsSource = "hosted-package" | "built-in" | "community";

/**
 * Installs the private hosted package's implementation (lib/hosted.ts, at boot). It takes precedence
 * over the built-in one whatever order the two were registered in. Passing null uninstalls it.
 */
export function registerInvoiceDocuments(port: InvoiceDocumentPort | null): void {
	globalThis.__alethiaInvoiceDocuments = port;
}

/**
 * Installs the console's built-in implementation (lib/billing/factura/register.ts, on import). It
 * answers only while no hosted package is installed. Passing null uninstalls it.
 */
export function registerBuiltInInvoiceDocuments(port: InvoiceDocumentPort | null): void {
	globalThis.__alethiaBuiltInInvoiceDocuments = port;
}

/** Which implementation `getInvoiceDocuments()` returns now; logged at boot and asserted by the overlay's boot check. */
export function invoiceDocumentsSource(): InvoiceDocumentsSource {
	if (globalThis.__alethiaInvoiceDocuments) return "hosted-package";
	if (globalThis.__alethiaBuiltInInvoiceDocuments) return "built-in";
	return "community";
}

/** The hosted package's port, else the built-in one, else the community default. */
export function getInvoiceDocuments(): InvoiceDocumentPort {
	return (
		globalThis.__alethiaInvoiceDocuments ?? globalThis.__alethiaBuiltInInvoiceDocuments ?? communityInvoiceDocuments
	);
}

// THE SHADOW SLOT (design 2026-12-03 §3.4). A third slot, for the hosted package while it is proved
// against the built-in issuer: lib/hosted.ts fills it instead of the hosted slot when
// ALETHIA_HOSTED_SHADOW=1. A port here NEVER answers a caller: `getInvoiceDocuments()` does not read
// this slot, so the built-in port stays the one in effect. Only the shadow experiment
// (lib/billing/shadow/) reads it, to run the package as a candidate that cannot write.

/** What built the shadow candidate, as the evidence records it. */
export interface ShadowCandidateInfo {
	/** The HostedCore version the package was offered. */
	coreVersion: number;
	/** The public commit the package's copy came from (its `UPSTREAM_COMMIT` export), when it says. */
	upstreamCommit: string | null;
}

/** The hosted package's port registered as the shadow candidate, and what built it. */
export interface ShadowInvoiceDocuments {
	port: InvoiceDocumentPort;
	candidate: ShadowCandidateInfo;
}

/** Whether a shadow candidate is registered in this process: logged at boot beside `invoiceDocumentsSource()`. */
export type ShadowInvoiceDocumentsSource = "hosted-package" | "none";

/** Installs (or, with null, removes) the shadow candidate. It never changes what `getInvoiceDocuments()` returns. */
export function registerShadowInvoiceDocuments(shadow: ShadowInvoiceDocuments | null): void {
	globalThis.__alethiaShadowInvoiceDocuments = shadow;
}

/** The shadow candidate, or null when this process runs no shadow experiment. */
export function getShadowInvoiceDocuments(): ShadowInvoiceDocuments | null {
	return globalThis.__alethiaShadowInvoiceDocuments ?? null;
}

/** Whether a shadow candidate is registered. */
export function shadowInvoiceDocumentsSource(): ShadowInvoiceDocumentsSource {
	return globalThis.__alethiaShadowInvoiceDocuments ? "hosted-package" : "none";
}
