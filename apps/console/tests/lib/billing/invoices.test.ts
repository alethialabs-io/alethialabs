// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EA-7 (#7323), #7368: mirrorPaidInvoice records the фактура the console issued as the invoice, and
// NOTHING else. When no compliant фактура exists it used to file Stripe's PDF and Stripe's number as
// "the invoice of record" without a word; now the row is written pending (factura_status 'pending',
// no number, no document, no hosted link the PDF route would redirect to) and the operator is
// alerted with the reason and the Art. 113(4) date. Since #7972 the document comes from the invoice
// document port, which is stubbed here; tests/lib/billing/factura/register.test.ts covers the
// фактура implementation behind it.

import type Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { insertValues, conflictSet } = vi.hoisted(() => ({
	insertValues: vi.fn(),
	conflictSet: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		insert: () => ({
			values: (v: unknown) => {
				insertValues(v);
				return {
					onConflictDoUpdate: async (cfg: { set: unknown }) => {
						conflictSet(cfg.set);
					},
				};
			},
		}),
	}),
}));
vi.mock("@/lib/billing/operator-alert", () => ({ alertOperator: vi.fn(async () => true) }));
const { issueForPaidInvoice } = vi.hoisted(() => ({ issueForPaidInvoice: vi.fn() }));
vi.mock("@/lib/billing/factura/register", () => ({}));
vi.mock("@/lib/billing/invoice-documents", () => ({
	getInvoiceDocuments: () => ({ issueForPaidInvoice }),
}));
const { scheduleShadowExperiment } = vi.hoisted(() => ({ scheduleShadowExperiment: vi.fn() }));
vi.mock("@/lib/billing/shadow/schedule", () => ({ scheduleShadowExperiment }));

import { NOT_ISSUED_HERE } from "@alethia/billing-api";
import { mirrorPaidInvoice, servicePeriodOf } from "@/lib/billing/invoices";
import type { FacturaFailure } from "@/lib/billing/factura/checks";
import { alertOperator } from "@/lib/billing/operator-alert";

/** The Art. 113(4) deadline the port reports for an invoice paid on 2027-01-10. */
const DUE_BY = new Date(Date.UTC(2027, 0, 15, 9, 0, 0));

/** A failed outcome as the port reports it. */
function failed(reason: string, dueBy: Date | null = DUE_BY) {
	return { ok: false as const, reason, detail: "the detail", dueBy };
}

const PAID_AT = Date.UTC(2027, 0, 10, 9, 0, 0) / 1000;

/** A paid Stripe invoice carrying Stripe's own (non-compliant) number, PDF and hosted page. */
function paidInvoice(): Stripe.Invoice {
	const inv = {
		id: "in_1",
		object: "invoice",
		customer: "cus_1",
		number: "OQDLWV3B-0031",
		total: 2900,
		currency: "usd",
		period_start: PAID_AT,
		period_end: PAID_AT + 30 * 86400,
		description: null,
		lines: { data: [{ description: "Pro plan" }] },
		invoice_pdf: "https://pay.stripe.com/invoice/acct/in_1/pdf",
		hosted_invoice_url: "https://invoice.stripe.com/i/acct/in_1",
		status_transitions: { paid_at: PAID_AT },
	};
	// Test-only: a fixture carries the fields the mirror reads, not all of Stripe's ~90.
	return inv as unknown as Stripe.Invoice;
}

/** The outcome the port returns when it issued (or found) the document. */
function issued() {
	return {
		ok: true as const,
		document: {
			number: "0000000042",
			pdfKey: "org_1/in_1.pdf",
			pdfSha256: "abc",
			fileName: "Invoice-0000000042.pdf",
		},
	};
}

const fetchMock = vi.fn();

describe("mirrorPaidInvoice (EA-7)", () => {
	beforeEach(() => {
		insertValues.mockReset();
		conflictSet.mockReset();
		vi.mocked(alertOperator).mockClear();
		issueForPaidInvoice.mockReset();
		scheduleShadowExperiment.mockReset();
		fetchMock.mockReset();
		vi.stubGlobal("fetch", fetchMock);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("records the фактура's ten-digit number and stored PDF as issued, and alerts nobody", async () => {
		issueForPaidInvoice.mockResolvedValueOnce(issued());
		await mirrorPaidInvoice(paidInvoice(), "org_1");
		expect(issueForPaidInvoice).toHaveBeenCalledWith({
			provider: "stripe",
			providerInvoiceId: "in_1",
			organizationId: "org_1",
			paidAt: new Date(PAID_AT * 1000),
			currency: "usd",
			totalMinor: 2900,
			raw: expect.objectContaining({ id: "in_1" }),
		});
		const row = insertValues.mock.calls[0][0];
		expect(row.number).toBe("0000000042");
		expect(row.pdfKey).toBe("org_1/in_1.pdf");
		expect(row.facturaStatus).toBe("issued");
		expect(conflictSet.mock.calls[0][0].facturaStatus).toBe("issued");
		expect(row.hostedInvoiceUrl).toBe("https://invoice.stripe.com/i/acct/in_1");
		expect(conflictSet.mock.calls[0][0].number).toBe("0000000042");
		expect(alertOperator).not.toHaveBeenCalled();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("on not_issued_here (the community default): mirrors the payment with no фактура status, alerts nobody", async () => {
		issueForPaidInvoice.mockResolvedValueOnce(failed(NOT_ISSUED_HERE, null));
		await mirrorPaidInvoice(paidInvoice(), "org_1");
		const row = insertValues.mock.calls[0][0];
		// NULL, not 'pending': the sweeper retries only pending rows, so nothing retries or pages hourly.
		expect(row.facturaStatus).toBeNull();
		expect(row.number).toBeNull();
		expect(row.pdfKey).toBeNull();
		expect(row.hostedInvoiceUrl).toBeNull();
		expect(row.status).toBe("paid");
		expect(row.amountTotal).toBe(2900);
		expect(conflictSet.mock.calls[0][0]).not.toHaveProperty("facturaStatus");
		expect(alertOperator).not.toHaveBeenCalled();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	const FAILURES: FacturaFailure[] = [
		"no_invoice_id",
		"recipient_incomplete",
		"no_ground_ruling",
		"vat_charged",
		"no_rate",
		"store_failed",
		"pdf_failed",
		"pdf_integrity",
	];

	it.each(FAILURES)("on %s: never files Stripe's PDF, number or page as the invoice", async (reason) => {
		issueForPaidInvoice.mockResolvedValueOnce(failed(reason));
		await mirrorPaidInvoice(paidInvoice(), "org_1");
		// Stripe's PDF is not fetched.
		expect(fetchMock).not.toHaveBeenCalled();
		const row = insertValues.mock.calls[0][0];
		expect(row.facturaStatus).toBe("pending");
		expect(row.number).toBeNull();
		expect(row.pdfKey).toBeNull();
		expect(row.hostedInvoiceUrl).toBeNull();
		// The payment itself is still recorded.
		expect(row.status).toBe("paid");
		expect(row.amountTotal).toBe(2900);
	});

	it.each(FAILURES)("on %s: alerts the operator with the reason and the deadline", async (reason) => {
		issueForPaidInvoice.mockResolvedValueOnce(failed(reason));
		await mirrorPaidInvoice(paidInvoice(), "org_1");
		expect(alertOperator).toHaveBeenCalledTimes(1);
		const alert = vi.mocked(alertOperator).mock.calls[0][0];
		expect(alert.subject).toEqual({ type: "stripe_customer", id: "cus_1" });
		expect(alert.summary).toContain("in_1");
		expect(alert.summary).toContain("org_1");
		expect(alert.summary).toContain(`${reason} — the detail`);
		// The port's deadline: paid 2027-01-10, Art. 113(4)'s five days run out on 2027-01-15.
		expect(alert.summary).toContain("2027-01-15");
		expect(alert.summary).toContain("replay_webhook");
	});

	it("a failure with no deadline still alerts, and names no date", async () => {
		issueForPaidInvoice.mockResolvedValueOnce(failed("store_failed", null));
		await mirrorPaidInvoice(paidInvoice(), "org_1");
		const alert = vi.mocked(alertOperator).mock.calls[0][0];
		expect(alert.summary).toContain("store_failed — the detail");
		expect(alert.summary).not.toContain("deadline");
	});

	it("a failed retry leaves a stored фактура alone", async () => {
		issueForPaidInvoice.mockResolvedValueOnce(failed("pdf_failed"));
		await mirrorPaidInvoice(paidInvoice(), "org_1");
		const set = conflictSet.mock.calls[0][0];
		expect(set).not.toHaveProperty("number");
		expect(set).not.toHaveProperty("pdfKey");
		expect(set).not.toHaveProperty("hostedInvoiceUrl");
		expect(set).not.toHaveProperty("facturaStatus");
	});

	it("a replay never rewrites what was paid, nor the status a refund set since (#9138)", async () => {
		issueForPaidInvoice.mockResolvedValueOnce(issued());
		await mirrorPaidInvoice(paidInvoice(), "org_1");
		const set = conflictSet.mock.calls[0][0];
		for (const fixed of ["status", "amountTotal", "currency", "paidAt", "organizationId", "stripeCustomerId"]) {
			expect(set).not.toHaveProperty(fixed);
		}
	});

	it("schedules the shadow experiment with the same source, only after the port issued (design 2026-12-03 §3.4)", async () => {
		issueForPaidInvoice.mockResolvedValueOnce(issued());
		await mirrorPaidInvoice(paidInvoice(), "org_1");
		expect(scheduleShadowExperiment).toHaveBeenCalledOnce();
		expect(scheduleShadowExperiment).toHaveBeenCalledWith(issueForPaidInvoice.mock.calls[0]?.[0]);

		scheduleShadowExperiment.mockReset();
		issueForPaidInvoice.mockResolvedValueOnce(failed("store_failed"));
		await mirrorPaidInvoice(paidInvoice(), "org_1");
		expect(scheduleShadowExperiment).not.toHaveBeenCalled();
	});

	it("does nothing for an invoice with no id", async () => {
		await mirrorPaidInvoice({ ...paidInvoice(), id: "" }, "org_1");
		expect(issueForPaidInvoice).not.toHaveBeenCalled();
		expect(insertValues).not.toHaveBeenCalled();
	});
});

// The Invoices list read "2 Dec 2026 – 2 Dec 2026" for the first invoice of a monthly subscription,
// whose фактура billed 02.12.2026 – 02.01.2027. Stripe's invoice-level period_start/period_end is the
// usage window, and for an invoice billed in advance at creation it is a single instant; the service
// period is on the lines.
describe("servicePeriodOf", () => {
	const DEC_2 = Date.UTC(2026, 11, 2, 10, 0, 0) / 1000;
	const JAN_2 = Date.UTC(2027, 0, 2, 10, 0, 0) / 1000;

	/** A subscription's first invoice: an empty invoice-level period, the real one on the lines. */
	function firstInvoice(lines: { period?: { start: number; end: number } }[]): Stripe.Invoice {
		// Test-only: a fixture carries the fields the reader uses, not all of Stripe's ~90.
		return { ...paidInvoice(), period_start: DEC_2, period_end: DEC_2, lines: { data: lines } } as unknown as Stripe.Invoice;
	}

	it("reads the service period off the lines, not the invoice's empty usage window", () => {
		const period = servicePeriodOf(firstInvoice([{ period: { start: DEC_2, end: JAN_2 } }]));
		expect(period).toEqual({ start: new Date(DEC_2 * 1000), end: new Date(JAN_2 * 1000) });
	});

	it("spans every line: earliest start to latest end, skipping a line with an empty period", () => {
		const MID = DEC_2 + 10 * 86400;
		const period = servicePeriodOf(
			firstInvoice([
				{ period: { start: MID, end: JAN_2 } },
				{ period: { start: DEC_2, end: MID } },
				{ period: { start: JAN_2 + 99, end: JAN_2 + 99 } },
			]),
		);
		expect(period).toEqual({ start: new Date(DEC_2 * 1000), end: new Date(JAN_2 * 1000) });
	});

	it("falls back to the invoice's own period when no line has one, and to none when that is empty too", () => {
		expect(servicePeriodOf(paidInvoice())).toEqual({
			start: new Date(PAID_AT * 1000),
			end: new Date((PAID_AT + 30 * 86400) * 1000),
		});
		expect(servicePeriodOf(firstInvoice([{}]))).toBeNull();
	});

	it("is what the mirror stores, on insert and on a replay", async () => {
		issueForPaidInvoice.mockResolvedValueOnce(issued());
		await mirrorPaidInvoice(firstInvoice([{ period: { start: DEC_2, end: JAN_2 } }]), "org_1");
		const row = insertValues.mock.calls.at(-1)?.[0];
		expect(row.periodStart).toEqual(new Date(DEC_2 * 1000));
		expect(row.periodEnd).toEqual(new Date(JAN_2 * 1000));
		// A replay corrects a row mirrored with the empty window before this.
		const set = conflictSet.mock.calls.at(-1)?.[0];
		expect(set.periodStart).toEqual(new Date(DEC_2 * 1000));
		expect(set.periodEnd).toEqual(new Date(JAN_2 * 1000));
	});
});
