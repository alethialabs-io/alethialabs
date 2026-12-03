// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Shared fixtures for the shadow experiment tests: the live фактура the control issued, the insert
// that reproduces it, and a stand-in for the hosted package bound to the ONE dispatching shadow core
// exactly as lib/hosted.ts registers the real one.

import type { InvoiceDocumentPort, IssueOutcome, PaidInvoiceSource } from "@alethia/billing-api";
import { vi } from "vitest";
import { buildFacturaSnapshot } from "@/lib/billing/factura/snapshot";
import { dispatchingShadowCore, sha256Hex } from "@/lib/billing/shadow/recording-core";
import type { Factura, FacturaInsert } from "@/lib/db/schema";
import type { ConsoleHostedCore } from "@/lib/hosted";
import { paidInvoice, USD_RATE } from "../factura/fixtures";

export const LIVE_PDF = new TextEncoder().encode("%PDF-live-0000000001");
export const PDF_KEY = "org_1/in_test_1.pdf";
export const INVOICE = paidInvoice({ currency: "usd" });
const SNAPSHOT = buildFacturaSnapshot(INVOICE, {
	number: "0000000001",
	issueDate: "2027-01-16",
	chargeableDate: "2027-01-15",
	noVatGround: "чл. 113, ал. 9 ЗДДС",
	eurRate: USD_RATE,
});

/** The live фактура the control issued. */
export const LIVE: Factura = {
	id: "f-live",
	createdAt: new Date("2027-01-16T10:00:00Z"),
	organizationId: "org_1",
	source: "stripe",
	number: "0000000001",
	kind: "invoice",
	originalFacturaId: null,
	stripeInvoiceId: "in_test_1",
	stripeRefundId: null,
	issueDate: "2027-01-16",
	chargeableDate: "2027-01-15",
	snapshot: SNAPSHOT,
	manualKey: null,
	orderNumber: null,
	transactionReference: null,
	paymentMethod: null,
	viesEvidence: null,
	pdfKey: PDF_KEY,
	pdfSha256: sha256Hex(LIVE_PDF),
};

/** The insert the issuer builds for `number`: identical to the live row's content. */
export function insertFor(number: string): FacturaInsert {
	return {
		organizationId: "org_1",
		number,
		kind: "invoice",
		stripeInvoiceId: "in_test_1",
		issueDate: "2027-01-16",
		chargeableDate: "2027-01-15",
		viesEvidence: null,
		snapshot: { ...SNAPSHOT, number },
	};
}

export const SOURCE: PaidInvoiceSource = {
	provider: "stripe",
	providerInvoiceId: "in_test_1",
	organizationId: "org_1",
	paidAt: new Date("2027-01-15T09:00:00Z"),
	currency: "usd",
	totalMinor: 5500,
	raw: INVOICE,
};

/** How the fake package departs from the live document, and what else it tries. */
export interface Behaviour {
	pdf?: Uint8Array;
	insert?: (insert: FacturaInsert) => FacturaInsert;
	/** Runs against the core after the document is stored. */
	extra?: (core: ConsoleHostedCore) => Promise<void>;
	/** Never finishes. */
	hang?: boolean;
	/** Records what the core handed it. */
	seen?: { now?: Date; vies?: unknown; rate?: unknown; prior?: unknown; eshop?: string | null };
}

/** A stand-in for the hosted package, bound to the ONE dispatching core like the real one. */
export function fakePackage(behaviour: Behaviour = {}): InvoiceDocumentPort {
	const core = dispatchingShadowCore(2);
	return {
		async issueForPaidInvoice(src): Promise<IssueOutcome> {
			if (behaviour.hang) await new Promise(() => undefined);
			if (await core.documents.findIssued(src.providerInvoiceId)) throw new Error("the candidate must issue, not find");
			if (behaviour.seen) {
				behaviour.seen.now = core.now();
				behaviour.seen.vies = await core.vies("DE", "DE123456789");
				behaviour.seen.rate = await core.eurRate("usd", "2027-01-15");
				behaviour.seen.prior = await core.priorVies("org_1", "DE123456789", null);
				behaviour.seen.eshop = core.directCard.nraEshopNumber();
			}
			const row = await core.documents.issue((n) => (behaviour.insert ?? ((i) => i))(insertFor(n)));
			if (!row) throw new Error("no row");
			const pdf = behaviour.pdf ?? LIVE_PDF;
			await core.storage.put(PDF_KEY, pdf);
			await core.documents.attachPdf(row.id, PDF_KEY, sha256Hex(pdf));
			if (behaviour.extra) await behaviour.extra(core);
			return { ok: true, document: { number: row.number, pdfKey: PDF_KEY, pdfSha256: sha256Hex(pdf), fileName: "x.pdf" } };
		},
		issueForRefund: async () => undefined,
		issuedFor: async () => null,
		sweep: async () => ({ retried: 0, paged: 0 }),
	};
}

/** A Stripe double with one read and two writes, each a spy. */
export function stripeDouble() {
	return {
		invoices: { retrieve: vi.fn(async (id: string) => ({ id })), create: vi.fn() },
		customers: { create: vi.fn(), listTaxIds: vi.fn() },
	};
}

/** Reads a field of an unknown object (a Stripe double behind the read-only proxy). */
export function member(value: unknown, name: string): unknown {
	if (typeof value !== "object" || value === null) throw new Error(`not an object at ${name}`);
	return Reflect.get(value, name);
}
