// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #7972, design PR 2: the in-tree фактура module as the hosted `InvoiceDocumentPort`. The four
// callers reach the issuer, the credit-note issuer and the sweeper only through the port now, so
// this file is what proves the adaptation keeps production's behaviour: the outcome mapping, the
// Art. 113(4) deadline, the refund routing, and that only the hosted instance registers.

import { createHash } from "node:crypto";
import { NOT_ISSUED_HERE } from "@alethia/billing-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stripeClient = vi.hoisted(() => ({ refunds: { list: vi.fn() } }));
vi.mock("@/lib/billing/stripe", () => ({ getStripe: () => stripeClient }));
vi.mock("@/lib/billing/factura/issue", () => ({
	issuesFacturi: vi.fn(() => false),
	requestFactura: vi.fn(),
	issuedFacturaFor: vi.fn(),
}));
vi.mock("@/lib/billing/factura/credit-note", () => ({
	issueCreditNotesForCharge: vi.fn(async () => []),
	issueCreditNoteForRefund: vi.fn(async () => []),
}));
vi.mock("@/lib/billing/factura/sweeper", () => ({
	FACTURA_DEADLINE_DAYS: 5,
	runFacturaSweep: vi.fn(),
}));

import { issueCreditNoteForRefund, issueCreditNotesForCharge } from "@/lib/billing/factura/credit-note";
import { issuedFacturaFor, issuesFacturi, requestFactura } from "@/lib/billing/factura/issue";
import { facturaInvoiceDocuments, hostedInvoiceDocuments } from "@/lib/billing/factura/register";
import { runFacturaSweep } from "@/lib/billing/factura/sweeper";
import {
	getInvoiceDocuments,
	invoiceDocumentsSource,
	registerInvoiceDocuments,
} from "@/lib/billing/invoice-documents";

const PAID_AT = new Date(Date.UTC(2027, 0, 10, 9, 0, 0));
const PDF = new Uint8Array([37, 80, 68, 70]);

/** A paid Stripe invoice as the mirror hands it to the port. */
function paidSource(raw: unknown = { id: "in_1", object: "invoice", currency: "usd", total: 2900 }) {
	return {
		provider: "stripe" as const,
		providerInvoiceId: "in_1",
		organizationId: "org_1",
		paidAt: PAID_AT,
		currency: "usd",
		totalMinor: 2900,
		raw,
	};
}

/** The фактура the issuer returns when it issued (or found) one. */
function issuedFactura() {
	return { number: "0000000042", currency: "usd", vatGround: "чл. 113, ал. 9 ЗДДС", pdfKey: "org_1/in_1.pdf", pdf: PDF };
}

beforeEach(() => {
	vi.mocked(requestFactura).mockReset();
	vi.mocked(issuedFacturaFor).mockReset();
	vi.mocked(issueCreditNotesForCharge).mockClear();
	vi.mocked(issueCreditNoteForRefund).mockClear();
	vi.mocked(runFacturaSweep).mockReset();
});
afterEach(() => {
	vi.mocked(issuesFacturi).mockReturnValue(false);
});

describe("registration", () => {
	it("importing the module registers the per-call hosted port, and reads no configuration doing it", () => {
		expect(getInvoiceDocuments()).toBe(hostedInvoiceDocuments);
		expect(issuesFacturi).not.toHaveBeenCalled();
	});

	it("registers in the BUILT-IN slot, so an installed hosted package still answers (#7972)", () => {
		expect(invoiceDocumentsSource()).toBe("built-in");
		const pkg = { issueForPaidInvoice: vi.fn(), issueForRefund: vi.fn(), issuedFor: vi.fn(), sweep: vi.fn() };
		registerInvoiceDocuments(pkg);
		try {
			expect(getInvoiceDocuments()).toBe(pkg);
			expect(invoiceDocumentsSource()).toBe("hosted-package");
		} finally {
			registerInvoiceDocuments(null);
		}
		expect(getInvoiceDocuments()).toBe(hostedInvoiceDocuments);
	});

	it("a self-managed instance gets the community answers: nothing issued, nothing paged", async () => {
		vi.mocked(issuesFacturi).mockReturnValue(false);
		const outcome = await hostedInvoiceDocuments.issueForPaidInvoice(paidSource());
		expect(outcome).toMatchObject({ ok: false, reason: NOT_ISSUED_HERE, dueBy: null });
		await expect(hostedInvoiceDocuments.issuedFor("in_1")).resolves.toBeNull();
		await expect(hostedInvoiceDocuments.sweep(new Date())).resolves.toEqual({ retried: 0, paged: 0 });
		await hostedInvoiceDocuments.issueForRefund({ providerChargeId: "ch_1", raw: { id: "ch_1", object: "charge" } });
		expect(requestFactura).not.toHaveBeenCalled();
		expect(issuedFacturaFor).not.toHaveBeenCalled();
		expect(runFacturaSweep).not.toHaveBeenCalled();
		expect(issueCreditNotesForCharge).not.toHaveBeenCalled();
	});

	it("the hosted instance is answered by the фактура module", async () => {
		vi.mocked(issuesFacturi).mockReturnValue(true);
		vi.mocked(requestFactura).mockResolvedValueOnce({ ok: true, factura: issuedFactura() });
		await expect(hostedInvoiceDocuments.issueForPaidInvoice(paidSource())).resolves.toMatchObject({ ok: true });
		expect(requestFactura).toHaveBeenCalledTimes(1);
	});
});

describe("issueForPaidInvoice", () => {
	it("returns the issued фактура as the document, with its hash and download name", async () => {
		vi.mocked(requestFactura).mockResolvedValueOnce({ ok: true, factura: issuedFactura() });
		const outcome = await facturaInvoiceDocuments.issueForPaidInvoice(paidSource());
		expect(requestFactura).toHaveBeenCalledWith(expect.objectContaining({ id: "in_1" }), "org_1");
		expect(outcome).toEqual({
			ok: true,
			document: {
				number: "0000000042",
				pdfKey: "org_1/in_1.pdf",
				pdfSha256: createHash("sha256").update(PDF).digest("hex"),
				fileName: "Invoice-0000000042.pdf",
				pdf: PDF,
			},
		});
	});

	it("a failure carries the Art. 113(4) deadline, five days from payment", async () => {
		vi.mocked(requestFactura).mockResolvedValueOnce({ ok: false, reason: "no_rate", detail: "no ECB rate" });
		const outcome = await facturaInvoiceDocuments.issueForPaidInvoice(paidSource());
		expect(outcome).toEqual({
			ok: false,
			reason: "no_rate",
			detail: "no ECB rate",
			dueBy: new Date(Date.UTC(2027, 0, 15, 9, 0, 0)),
		});
	});

	it("not_supplier is the community answer: no document, no deadline", async () => {
		vi.mocked(requestFactura).mockResolvedValueOnce({ ok: false, reason: "not_supplier", detail: "not hosted" });
		const outcome = await facturaInvoiceDocuments.issueForPaidInvoice(paidSource());
		expect(outcome).toEqual({ ok: false, reason: NOT_ISSUED_HERE, detail: "not hosted", dueBy: null });
	});

	it("refuses a provider object that is not a Stripe invoice, without calling the issuer", async () => {
		const outcome = await facturaInvoiceDocuments.issueForPaidInvoice(paidSource({ id: "ch_1", object: "charge" }));
		expect(outcome).toMatchObject({ ok: false, reason: "no_invoice_id", dueBy: null });
		expect(requestFactura).not.toHaveBeenCalled();
	});
});

describe("issueForRefund", () => {
	it("with no refund id, documents every refund of the charge", async () => {
		const charge = { id: "ch_1", object: "charge", payment_intent: "pi_1" };
		await facturaInvoiceDocuments.issueForRefund({ providerChargeId: "ch_1", raw: charge });
		expect(issueCreditNotesForCharge).toHaveBeenCalledWith(charge, stripeClient);
		expect(issueCreditNoteForRefund).not.toHaveBeenCalled();
	});

	it("with a refund id, documents that one refund", async () => {
		const refund = { id: "re_1", object: "refund", status: "succeeded", payment_intent: "pi_1" };
		await facturaInvoiceDocuments.issueForRefund({ providerChargeId: "ch_1", providerRefundId: "re_1", raw: refund });
		expect(issueCreditNoteForRefund).toHaveBeenCalledWith(refund, stripeClient);
		expect(issueCreditNotesForCharge).not.toHaveBeenCalled();
	});

	it("a store failure propagates, so the webhook fails and Stripe redelivers", async () => {
		vi.mocked(issueCreditNotesForCharge).mockRejectedValueOnce(new Error("credit note: store_failed"));
		await expect(
			facturaInvoiceDocuments.issueForRefund({ providerChargeId: "ch_1", raw: { id: "ch_1", object: "charge" } }),
		).rejects.toThrow("store_failed");
	});
});

describe("issuedFor", () => {
	it("returns the issued фактура as the document", async () => {
		vi.mocked(issuedFacturaFor).mockResolvedValueOnce(issuedFactura());
		await expect(facturaInvoiceDocuments.issuedFor("in_1")).resolves.toMatchObject({
			number: "0000000042",
			fileName: "Invoice-0000000042.pdf",
			pdf: PDF,
		});
		expect(issuedFacturaFor).toHaveBeenCalledWith("in_1");
	});

	it("returns null when none was issued", async () => {
		vi.mocked(issuedFacturaFor).mockResolvedValueOnce(null);
		await expect(facturaInvoiceDocuments.issuedFor("in_1")).resolves.toBeNull();
	});
});

describe("sweep", () => {
	it("reports the retries and the operator pages of one sweeper pass", async () => {
		const now = new Date();
		vi.mocked(runFacturaSweep).mockResolvedValueOnce({
			retried: 3,
			issued: 1,
			delivered: 0,
			alerted: 2,
			viesRechecked: 1,
			viesInvalid: 1,
			pdfsRendered: 0,
			failures: 2,
		});
		// A VIES re-check that found the number invalid paged the operator too (sweeper.ts step 2b).
		await expect(facturaInvoiceDocuments.sweep(now)).resolves.toEqual({ retried: 3, paged: 3 });
		expect(runFacturaSweep).toHaveBeenCalledWith(now);
	});
});
