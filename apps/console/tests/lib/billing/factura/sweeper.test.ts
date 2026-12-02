// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #7369: one pass of the фактура sweeper. An owed фактура that now issues is written onto its mirror
// row; one that still fails pages the operator only from day 3 of the Art. 113(4) window, once per
// claim; a Stripe read that throws is a failure, not a crash; a PDF-less credit note is rendered.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/storage", () => ({ storage: { put: vi.fn(), get: vi.fn() } }));
vi.mock("@/lib/billing/stripe", () => ({ getStripe: vi.fn() }));
vi.mock("@/lib/billing/operator-alert", () => ({ alertOperator: vi.fn(async () => true) }));

import type { FacturaOutcome } from "@/lib/billing/factura/issue";
import { buildFacturaSnapshot } from "@/lib/billing/factura/snapshot";
import {
	type InvoiceReader,
	type IssuedDocument,
	type PendingInvoice,
	runFacturaSweep,
	type SweepDeps,
	type SweepStore,
	type ViesRecheckCandidate,
} from "@/lib/billing/factura/sweeper";
import type { ViesResult } from "@/lib/billing/vies";
import type { FacturaViesEvidence } from "@/types/jsonb.types";
import type { Factura } from "@/lib/db/schema";
import { paidInvoice } from "./fixtures";

// Only Alethia's hosted instance issues фактури (issue.ts `issuesFacturi`); every test here runs as
// that instance unless it says otherwise.
beforeEach(() => {
	vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
});
afterEach(() => {
	vi.unstubAllEnvs();
});

const NOW = new Date(Date.UTC(2027, 0, 20, 12, 0, 0));
const DAY = 24 * 60 * 60 * 1000;

/** A pending mirror row paid `daysAgo` days before NOW. */
function pending(id: string, daysAgo: number): PendingInvoice {
	return {
		id,
		organizationId: "org_1",
		stripeInvoiceId: `in_${id}`,
		stripeCustomerId: "cus_1",
		paidAt: new Date(NOW.getTime() - daysAgo * DAY),
		status: "paid",
	};
}

/** A store over `rows`, recording what was marked and claimed; a claim succeeds once per row. */
function store(rows: PendingInvoice[], notes: Factura[] = [], rechecks: ViesRecheckCandidate[] = []): SweepStore & {
	marked: Map<string, IssuedDocument>;
	claims: string[];
	rechecked: Map<string, FacturaViesEvidence>;
} {
	const marked = new Map<string, IssuedDocument>();
	const claims: string[] = [];
	const rechecked = new Map<string, FacturaViesEvidence>();
	return {
		marked,
		claims,
		rechecked,
		async viesRecheckCandidates() {
			return rechecks.filter((c) => !rechecked.has(c.invoiceRowId));
		},
		async recordViesRecheck(id, evidence) {
			if (rechecked.has(id)) return false;
			rechecked.set(id, evidence);
			return true;
		},
		async pendingInvoices() {
			return rows.filter((r) => !marked.has(r.id));
		},
		async markIssued(id, doc) {
			// The compare-and-set: only the first write flips a pending row.
			if (marked.has(id)) return false;
			marked.set(id, doc);
			return true;
		},
		async claimAlert(id) {
			if (claims.includes(id)) return false;
			claims.push(id);
			return true;
		},
		async documentsWithoutPdf() {
			return notes;
		},
	};
}

/** A Stripe double whose `invoices.retrieve` returns the fixture invoice, or throws for `failing`. */
function stripe(failing: ReadonlySet<string> = new Set()): InvoiceReader {
	return {
		invoices: {
			retrieve: vi.fn(async (id: string) => {
				if (failing.has(id)) throw new Error("stripe 500");
				return { ...paidInvoice({ id }), hosted_invoice_url: `https://pay/${id}` };
			}),
		},
	};
}

/** A credit note with no PDF attached. */
function pdfLessNote(): Factura {
	return {
		id: "f9",
		organizationId: "org_1",
		source: "stripe",
		manualKey: null,
		orderNumber: null,
		transactionReference: null,
		paymentMethod: null,
		viesEvidence: null,
		number: "0000000009",
		kind: "credit_note",
		originalFacturaId: "f1",
		stripeInvoiceId: "in_a",
		stripeRefundId: "re_1",
		issueDate: "2027-01-19",
		chargeableDate: "2027-01-19",
		snapshot: buildFacturaSnapshot(paidInvoice(), {
			number: "0000000009",
			issueDate: "2027-01-19",
			chargeableDate: "2027-01-19",
			noVatGround: "чл. 113, ал. 9 ЗДДС",
			eurRate: null,
		}),
		pdfKey: null,
		pdfSha256: null,
		createdAt: new Date(NOW.getTime() - DAY),
	};
}

const ISSUED: FacturaOutcome = {
	ok: true,
	factura: { number: "0000000007", currency: "eur", vatGround: "чл. 113, ал. 9 ЗДДС", pdfKey: "org_1/in_a.pdf", pdf: new Uint8Array() },
};
const NO_RATE: FacturaOutcome = { ok: false, reason: "no_rate", detail: "no ECB rate" };

describe("runFacturaSweep", () => {
	it("does nothing on a self-managed instance: no Stripe read, no issue, no page, no PDF", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "self-managed");
		const s = store([pending("old", 4)], [pdfLessNote()]);
		const st = stripe();
		const request = vi.fn(async () => ISSUED);
		const document = vi.fn(async () => ISSUED);
		const alert = vi.fn(async () => true);
		const report = await runFacturaSweep(NOW, { store: s, stripe: st, request, document, alert });
		expect(report).toEqual({
			retried: 0,
			issued: 0,
			delivered: 0,
			alerted: 0,
			viesRechecked: 0,
			viesInvalid: 0,
			pdfsRendered: 0,
			failures: 0,
		});
		expect(st.invoices.retrieve).not.toHaveBeenCalled();
		expect(request).not.toHaveBeenCalled();
		expect(document).not.toHaveBeenCalled();
		expect(alert).not.toHaveBeenCalled();
		expect(s.marked.size).toBe(0);
		expect(s.claims).toEqual([]);
	});

	it("writes a фактура that now issues onto its mirror row, and pages nobody", async () => {
		const s = store([pending("a", 4)]);
		const alert = vi.fn(async () => true);
		const report = await runFacturaSweep(NOW, { store: s, stripe: stripe(), request: async () => ISSUED, alert, deliver: async () => {} });
		expect(s.marked.get("a")).toEqual({ number: "0000000007", pdfKey: "org_1/in_a.pdf", hostedInvoiceUrl: "https://pay/in_a" });
		expect(report).toMatchObject({ retried: 1, issued: 1, alerted: 0, failures: 0 });
		expect(alert).not.toHaveBeenCalled();
	});

	it("pages for a фактура still owed on day 3, not on day 2, and names the deadline", async () => {
		const s = store([pending("young", 2), pending("old", 3.5)]);
		const alert = vi.fn(async () => true);
		const report = await runFacturaSweep(NOW, { store: s, stripe: stripe(), request: async () => NO_RATE, alert });
		expect(report).toMatchObject({ retried: 2, issued: 0, alerted: 1, failures: 2 });
		expect(s.claims).toEqual(["old"]);
		expect(alert).toHaveBeenCalledWith(
			expect.objectContaining({ summary: expect.stringContaining("Art. 113(4) ЗДДС deadline: 2027-01-22") }),
		);
		expect(alert).toHaveBeenCalledWith(expect.objectContaining({ summary: expect.stringContaining("no_rate") }));
	});

	it("pages once when another pass already claimed the alert", async () => {
		const s = store([pending("old", 4)]);
		const alert = vi.fn(async () => true);
		await runFacturaSweep(NOW, { store: s, stripe: stripe(), request: async () => NO_RATE, alert });
		await runFacturaSweep(NOW, { store: s, stripe: stripe(), request: async () => NO_RATE, alert });
		expect(alert).toHaveBeenCalledTimes(1);
	});

	it("counts a Stripe read that throws as a failure and still checks the deadline", async () => {
		const s = store([pending("b", 4), pending("c", 1)]);
		const alert = vi.fn(async () => true);
		const request = vi.fn(async () => ISSUED);
		const report = await runFacturaSweep(NOW, { store: s, stripe: stripe(new Set(["in_b"])), request, alert, deliver: async () => {} });
		expect(report).toMatchObject({ retried: 2, issued: 1, alerted: 1, failures: 1 });
		expect(s.marked.has("c")).toBe(true);
		expect(alert).toHaveBeenCalledWith(expect.objectContaining({ summary: expect.stringContaining("in_b") }));
	});

	it("renders the PDF of a credit note that has none", async () => {
		const document = vi.fn(async (): Promise<FacturaOutcome> => ISSUED);
		const report = await runFacturaSweep(NOW, {
			store: store([], [pdfLessNote()]),
			stripe: stripe(),
			request: async () => ISSUED,
			document,
			alert: vi.fn(async () => true),
		});
		expect(document).toHaveBeenCalledTimes(1);
		expect(report.pdfsRendered).toBe(1);
	});

	// Н-18 чл. 52о ал. 5: a фактура issued late reaches the customer, once.
	describe("the late receipt", () => {
		it("is delivered by the pass that issues the фактура", async () => {
			const s = store([pending("a", 1)]);
			const deliver = vi.fn(async () => {});
			const report = await runFacturaSweep(NOW, { store: s, stripe: stripe(), request: async () => ISSUED, alert: vi.fn(async () => true), deliver });
			expect(deliver).toHaveBeenCalledTimes(1);
			expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ id: "a", stripeInvoiceId: "in_a" }));
			expect(report.delivered).toBe(1);
		});

		it("is not delivered by a pass whose write found the row already issued (another pass won)", async () => {
			const s = store([pending("a", 1)]);
			s.marked.set("a", { number: "0000000007", pdfKey: "k", hostedInvoiceUrl: null });
			const raced: SweepStore = { ...s, pendingInvoices: async () => [pending("a", 1)] };
			const deliver = vi.fn(async () => {});
			await runFacturaSweep(NOW, { store: raced, stripe: stripe(), request: async () => ISSUED, alert: vi.fn(async () => true), deliver });
			expect(deliver).not.toHaveBeenCalled();
		});

		it("is not sent for a payment that was refunded or voided", async () => {
			const s = store([{ ...pending("a", 1), status: "refunded" }, { ...pending("b", 1), status: "void" }]);
			const deliver = vi.fn(async () => {});
			const report = await runFacturaSweep(NOW, { store: s, stripe: stripe(), request: async () => ISSUED, alert: vi.fn(async () => true), deliver });
			expect(report.issued).toBe(2);
			expect(deliver).not.toHaveBeenCalled();
		});

		it("a delivery that fails is logged, keeps the фактура issued, and is not retried", async () => {
			const s = store([pending("a", 1)]);
			const deliver = vi.fn(async () => {
				throw new Error("ses down");
			});
			const report = await runFacturaSweep(NOW, { store: s, stripe: stripe(), request: async () => ISSUED, alert: vi.fn(async () => true), deliver });
			expect(report).toMatchObject({ issued: 1, delivered: 0, failures: 0 });
			expect(s.marked.has("a")).toBe(true);
			await runFacturaSweep(NOW, { store: s, stripe: stripe(), request: async () => ISSUED, alert: vi.fn(async () => true), deliver });
			expect(deliver).toHaveBeenCalledTimes(1);
		});
	});

	// Research §11: a reverse charge issued while VIES was down, on an earlier confirmation.
	describe("the VIES re-check (step 2b)", () => {
		/** A фактура issued on an `unavailable` answer with an earlier confirmation. */
		const candidate: ViesRecheckCandidate = {
			invoiceRowId: "inv_rc",
			organizationId: "org_1",
			stripeInvoiceId: "in_rc",
			stripeCustomerId: "cus_rc",
			number: "0000000011",
			evidence: {
				country: "DE",
				vatNumber: "DE123456789",
				verdict: "unavailable",
				checkedAt: null,
				requestIdentifier: null,
				name: null,
				reason: "MS_UNAVAILABLE",
				prior: { source: "factura", reference: "0000000003", checkedAt: null, requestIdentifier: null },
			},
		};
		/** An operator-alert double that keeps what it was asked to say. */
		const alertDouble = () => vi.fn(async (_input: { summary: string }) => true);
		const run = (s: SweepStore, vies: (c: string, v: string) => Promise<ViesResult>, alert = alertDouble()) =>
			runFacturaSweep(NOW, { store: s, stripe: stripe(), request: async () => ISSUED, document: async () => ISSUED, alert, vies });

		it("keeps a valid answer on the invoice row and pages nobody", async () => {
			const s = store([], [], [candidate]);
			const alert = alertDouble();
			const vies = vi.fn(async (): Promise<ViesResult> => ({ status: "valid", name: "ACME", address: null, requestIdentifier: "WAPI9", checkedAt: NOW }));
			const report = await run(s, vies, alert);
			expect(vies).toHaveBeenCalledWith("DE", "DE123456789");
			expect(s.rechecked.get("inv_rc")).toMatchObject({ verdict: "valid", requestIdentifier: "WAPI9" });
			expect(report).toMatchObject({ viesRechecked: 1, viesInvalid: 0 });
			expect(alert).not.toHaveBeenCalled();
		});

		it("pages the operator ONCE for an invalid answer: credit note + 20% фактура, the company bears the VAT", async () => {
			const s = store([], [], [candidate]);
			const alert = alertDouble();
			const vies = vi.fn(async (): Promise<ViesResult> => ({ status: "invalid", checkedAt: NOW }));
			const report = await run(s, vies, alert);
			await run(s, vies, alert);
			expect(report).toMatchObject({ viesRechecked: 1, viesInvalid: 1 });
			expect(s.rechecked.get("inv_rc")).toMatchObject({ verdict: "invalid" });
			expect(alert).toHaveBeenCalledTimes(1);
			const summary = alert.mock.calls[0]?.[0]?.summary ?? "";
			expect(summary).toContain("credit note for фактура 0000000011");
			expect(summary).toContain("20% Bulgarian VAT");
			expect(summary).toContain("company bears it");
		});

		it("keeps asking while VIES is still unavailable, and records nothing", async () => {
			const s = store([], [], [candidate]);
			const vies = vi.fn(async (): Promise<ViesResult> => ({ status: "unavailable", reason: "timeout" }));
			const report = await run(s, vies);
			await run(s, vies);
			expect(vies).toHaveBeenCalledTimes(2);
			expect(s.rechecked.size).toBe(0);
			expect(report.viesRechecked).toBe(0);
		});
	});
});
