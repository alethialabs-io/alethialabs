// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The paged invoices read (lib/rpc/procedures/billing.ts `readInvoicesPage`, LST-11 #7493) over both
// sources `queryInvoicesPage` returns: a Stripe-era mirrored invoice keeps its own id and фактура
// rule, and a mirrored Paddle invoice (Paddle is the merchant of record) is listed under PADDLE's
// transaction id — the key the PDF route answers with Paddle's own PDF — never under the mirror's
// row uuid, which only orders the list.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { authorizeRead, queryInvoicesPage, stripe, getOrgBilling, readSubscription } = vi.hoisted(() => ({
	authorizeRead: vi.fn(async () => ({ orgId: "org-1" })),
	queryInvoicesPage: vi.fn(),
	/** Whether a Stripe key is configured; off unless a test turns it on. */
	stripe: { configured: false },
	getOrgBilling: vi.fn(
		async (): Promise<{ status: string; stripeSubscriptionId: string; stripeSubscriptionEventAt: null } | null> =>
			null,
	),
	readSubscription: vi.fn(),
}));
vi.mock("@/lib/billing/config", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/billing/config")>()),
	isStripeConfigured: () => stripe.configured,
}));
vi.mock("@/lib/billing/queries", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/billing/queries")>()),
	getOrgBilling,
}));
vi.mock("@/lib/billing/subscription-cache", () => ({ readSubscription }));
vi.mock("@/lib/authz/guard", () => ({ authorizeRead, authorizeQuiet: vi.fn(), currentActor: vi.fn(), authorize: vi.fn() }));
vi.mock("@/lib/queries/billing", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/queries/billing")>()),
	queryInvoicesPage,
}));

import type { PaddleTransaction } from "@/lib/db/schema";
import { paddleTransactionToInvoiceInfo, readInvoicesPage } from "@/lib/rpc/procedures/billing";

const PADDLE: PaddleTransaction = {
	id: "00000000-0000-4000-8000-000000000002",
	organizationId: "org-1",
	paddleTransactionId: "txn_01abc",
	paddleSubscriptionId: "sub_01",
	paddleCustomerId: "ctm_01",
	status: "completed",
	origin: "subscription_recurring",
	currency: "EUR",
	subtotalMinor: 1800,
	taxMinor: 378,
	totalMinor: 2178,
	invoiceNumber: "325-10001",
	billingPeriodStart: new Date("2026-11-01T00:00:00.000Z"),
	billingPeriodEnd: new Date("2026-12-01T00:00:00.000Z"),
	billedAt: new Date("2026-11-01T00:00:05.000Z"),
	refundedAt: null,
	chargebackAt: null,
	customData: null,
	eventOccurredAt: null,
	createdAt: new Date("2026-11-01T00:00:06.000Z"),
	updatedAt: new Date("2026-11-01T00:00:06.000Z"),
};

const LOCAL = {
	id: "00000000-0000-4000-8000-000000000001",
	organizationId: "org-1",
	number: "F-1",
	amountTotal: 2000,
	currency: "usd",
	status: "paid",
	paidAt: new Date("2026-10-01T00:00:00.000Z"),
	createdAt: new Date("2026-10-01T00:00:00.000Z"),
	periodStart: null,
	periodEnd: null,
	description: "Pro",
	facturaStatus: "issued",
	pdfKey: "k/1.pdf",
};

beforeEach(() => {
	queryInvoicesPage.mockReset();
	stripe.configured = false;
	getOrgBilling.mockReset();
	getOrgBilling.mockResolvedValue(null);
	readSubscription.mockReset();
});

describe("readInvoicesPage — both sources in one page", () => {
	it("maps each row by its source and keeps the page's cursor and facets", async () => {
		const facets = { status: [{ value: "paid", label: null, count: 2 }] };
		queryInvoicesPage.mockResolvedValue({
			rows: [
				{ source: "paddle", transaction: PADDLE },
				{ source: "invoice", invoice: LOCAL },
			],
			nextCursor: "c",
			facets,
			universeEmpty: false,
		});
		const page = await readInvoicesPage({ status: ["paid"] }, { limit: 2 });
		expect(queryInvoicesPage).toHaveBeenCalledWith("org-1", expect.objectContaining({ status: ["paid"] }), { limit: 2 });
		expect(page.rows.map((r) => r.id)).toEqual(["txn_01abc", LOCAL.id]);
		expect(page.rows[1]).toMatchObject({ number: "F-1", facturaIssued: true, document: "issued", currency: "usd" });
		expect(page).toMatchObject({ nextCursor: "c", facets, universeEmpty: false });
	});
});

// Page look 1 Jan: the card said "$40.00 failed on 1 Feb" while the table below it had no such row.
// Stripe's open invoice is not in the paid-only mirror, so the read adds it, first, on page one.
describe("readInvoicesPage — the failed charge the card names", () => {
	/** A past-due org whose subscription's latest invoice is open with $40 due. */
	function pastDue() {
		stripe.configured = true;
		getOrgBilling.mockResolvedValue({
			status: "past_due",
			stripeSubscriptionId: "sub_1",
			stripeSubscriptionEventAt: null,
		});
		readSubscription.mockResolvedValue({
			latest_invoice: {
				id: "in_open",
				status: "open",
				amount_due: 4000,
				currency: "usd",
				created: Date.UTC(2027, 1, 1) / 1000,
				status_transitions: { finalized_at: Date.UTC(2027, 1, 1) / 1000 },
				next_payment_attempt: Date.UTC(2027, 1, 4) / 1000,
				period_start: Date.UTC(2027, 0, 1) / 1000,
				period_end: Date.UTC(2027, 1, 1) / 1000,
			},
		});
		queryInvoicesPage.mockResolvedValue({
			rows: [{ source: "invoice", invoice: LOCAL }],
			nextCursor: null,
			facets: { status: [{ value: "paid", label: null, count: 1 }] },
			universeEmpty: false,
		});
	}

	it("heads the first page as an unpaid, overdue row, and is counted in the facet", async () => {
		pastDue();
		const page = await readInvoicesPage({}, { limit: 3 });
		expect(page.rows.map((r) => r.id)).toEqual(["in_open", LOCAL.id]);
		expect(page.rows[0]).toMatchObject({
			status: "overdue",
			document: "unpaid",
			facturaIssued: false,
			number: null,
			total: 4000,
			currency: "usd",
			paidAt: "2027-02-01T00:00:00.000Z",
		});
		expect(page.facets?.status).toContainEqual({ value: "overdue", label: null, count: 1 });
	});

	it("is not repeated on a later page, nor shown under a filter that excludes it", async () => {
		pastDue();
		const later = await readInvoicesPage({}, { cursor: { at: "2026-10-01T00:00:00.000Z", id: LOCAL.id }, limit: 3 });
		expect(later.rows.map((r) => r.id)).toEqual([LOCAL.id]);
		const paidOnly = await readInvoicesPage({ status: ["paid"] }, { limit: 3 });
		expect(paidOnly.rows.map((r) => r.id)).toEqual([LOCAL.id]);
	});

	it("counts it in the facet from the unfiltered universe: the same with a filter as without", async () => {
		pastDue();
		const all = await readInvoicesPage({}, { limit: 3 });
		const paidOnly = await readInvoicesPage({ status: ["paid"] }, { limit: 3 });
		expect(paidOnly.facets).toEqual(all.facets);
	});

	it("is absent when the plan is not past due", async () => {
		pastDue();
		getOrgBilling.mockResolvedValue({ status: "active", stripeSubscriptionId: "sub_1", stripeSubscriptionEventAt: null });
		const page = await readInvoicesPage({}, { limit: 3 });
		expect(page.rows.map((r) => r.id)).toEqual([LOCAL.id]);
		expect(readSubscription).not.toHaveBeenCalled();
	});
});

describe("paddleTransactionToInvoiceInfo", () => {
	it("is Paddle's transaction id, number, total, billed instant and period", () => {
		expect(paddleTransactionToInvoiceInfo(PADDLE)).toEqual({
			id: "txn_01abc",
			number: "325-10001",
			total: 2178,
			currency: "eur",
			status: "paid",
			paidAt: "2026-11-01T00:00:05.000Z",
			periodStart: "2026-11-01T00:00:00.000Z",
			periodEnd: "2026-12-01T00:00:00.000Z",
			description: null,
			facturaIssued: true,
			document: "issued",
		});
	});

	it("is not downloadable until Paddle has numbered it, and reads refunded after a refund", () => {
		expect(paddleTransactionToInvoiceInfo({ ...PADDLE, invoiceNumber: null })).toMatchObject({ number: null, facturaIssued: false });
		expect(paddleTransactionToInvoiceInfo({ ...PADDLE, refundedAt: new Date() }).status).toBe("refunded");
		// A billed-but-unpaid invoice is due, not paid; a past-due one is overdue.
		expect(paddleTransactionToInvoiceInfo({ ...PADDLE, status: "billed" }).status).toBe("open");
		expect(paddleTransactionToInvoiceInfo({ ...PADDLE, status: "past_due" }).status).toBe("overdue");
	});
});
