// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Invoices list's "Billing period" column. The first invoice of a monthly subscription was listed
// as "2 Dec 2026 – 2 Dec 2026" while its фактура billed 02.12.2026 – 02.01.2027: the mirror stored
// Stripe's invoice-level period, which for an invoice billed in advance at creation is an empty usage
// window. The mirror now stores the lines' service period (tests/lib/billing/invoices.test.ts); a row
// mirrored before that still holds the empty window, and the list must not print it as a period.

import { describe, expect, it, vi } from "vitest";
import { formatDate } from "@repo/format";
import type { InvoiceInfo } from "@/lib/rpc/procedures/billing";

vi.mock("next/navigation", () => ({ useParams: () => ({ org: "acme" }) }));

import { formatBillingPeriod } from "@/components/settings/billing/invoices-table";

/** A paid invoice with the given period. */
function invoice(periodStart: string | null, periodEnd: string | null): InvoiceInfo {
	return {
		id: "00000000-0000-4000-8000-000000000001",
		number: "0000000001",
		total: 2160,
		currency: "eur",
		status: "paid",
		paidAt: "2026-12-02T10:00:00.000Z",
		periodStart,
		periodEnd,
		description: null,
		facturaIssued: true,
		document: "issued",
	};
}

describe("formatBillingPeriod", () => {
	it("prints a service period that runs forwards", () => {
		const start = "2026-12-02T10:00:00.000Z";
		const end = "2027-01-02T10:00:00.000Z";
		expect(formatBillingPeriod(invoice(start, end))).toBe(`${formatDate(start)} – ${formatDate(end)}`);
	});

	it("does not print an empty period as a span: it falls back to the paid month", () => {
		const at = "2026-12-02T10:00:00.000Z";
		const text = formatBillingPeriod(invoice(at, at));
		expect(text).toBe(formatDate(at, "month"));
		expect(text).not.toContain("–");
	});

	it("falls back to the paid month when the period is unknown", () => {
		expect(formatBillingPeriod(invoice(null, null))).toBe(formatDate("2026-12-02T10:00:00.000Z", "month"));
	});
});
