// @vitest-environment node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Наредба Н-18 чл. 52о data of a Stripe фактура (snapshot.ts), its QR code (document.tsx)
// and the date-aware supplier status (vat-treatment.ts). The QR payload's field order is ONE documented
// constant (Прил. 18а: seven positions, the second one empty), so the test pins it: changing the order
// must change this.

import { describe, expect, it, vi } from "vitest";
import {
	buildEshopDocument,
	discountMinor,
	ESHOP_NUMBER_ENV,
	eshopNumber,
	type InvoicePaymentLike,
	type InvoicePaymentsReader,
	paymentMethodLabel,
	QR_FIELD_ORDER,
	qrPayload,
	sofiaDateTime,
	stripePaymentLookup,
} from "@/lib/billing/factura/snapshot";
import { QR_PRINT_SIZE_PT, qrMatrix, qrPath } from "@/lib/billing/factura/document";
import { registeredOn, supplierFactsOn } from "@/lib/billing/factura/vat-treatment";

describe("the QR payload (Прил. 18а)", () => {
	it("is seven fields in the Прил. 18а order, the second one empty, joined by *", () => {
		expect(QR_FIELD_ORDER).toEqual(["eshopNumber", "empty", "orderNumber", "transactionReference", "date", "time", "totalEur"]);
		expect(
			qrPayload({
				eshopNumber: "RF0001234",
				orderNumber: "in_1",
				transactionReference: "pi_1",
				date: "2027-01-15",
				time: "09:05:07",
				totalEur: "66.00",
			}),
		).toBe("RF0001234**in_1*pi_1*2027-01-15*09:05:07*66.00");
	});

	it("splits back into the annex's seven positions, so a positional reader finds every field", () => {
		const fields = qrPayload({
			eshopNumber: "RF0001234",
			orderNumber: "in_1",
			transactionReference: "pi_1",
			date: "2027-01-15",
			time: "09:05:07",
			totalEur: "1234.50",
		}).split("*");
		expect(fields).toEqual(["RF0001234", "", "in_1", "pi_1", "2027-01-15", "09:05:07", "1234.50"]);
		expect(fields[4]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		expect(fields[5]).toMatch(/^\d{2}:\d{2}:\d{2}$/);
		expect(fields[6]).toMatch(/^\d+\.\d{2}$/);
	});

	it("refuses a field holding the separator or a non-ASCII character", () => {
		const base = { eshopNumber: "1", orderNumber: "in_1", transactionReference: "pi_1", date: "2027-01-15", time: "00:00:00", totalEur: "1.00" };
		expect(() => qrPayload({ ...base, orderNumber: "in*1" })).toThrow();
		expect(() => qrPayload({ ...base, orderNumber: "поръчка" })).toThrow();
	});
});

describe("sofiaDateTime", () => {
	it("prints the Sofia wall clock, 24-hour and zero-padded, across the DST change", () => {
		expect(sofiaDateTime(new Date(Date.UTC(2027, 0, 15, 7, 5, 7)))).toEqual({ date: "2027-01-15", time: "09:05:07" });
		expect(sofiaDateTime(new Date(Date.UTC(2027, 6, 15, 21, 0, 0)))).toEqual({ date: "2027-07-16", time: "00:00:00" });
	});
});

describe("eshopNumber", () => {
	it("reads the configured NRA number, and treats a missing or malformed one as none", () => {
		expect(eshopNumber({ [ESHOP_NUMBER_ENV]: " RF0001234 " })).toBe("RF0001234");
		expect(eshopNumber({})).toBeNull();
		expect(eshopNumber({ [ESHOP_NUMBER_ENV]: "" })).toBeNull();
		expect(eshopNumber({ [ESHOP_NUMBER_ENV]: "12345678901" })).toBeNull();
		expect(eshopNumber({ [ESHOP_NUMBER_ENV]: "RF 1*2" })).toBeNull();
	});
});

describe("buildEshopDocument", () => {
	it("prints the payment method and encodes the EUR total with two decimals", () => {
		const doc = buildEshopDocument({
			eshopNumber: "RF0001234",
			orderNumber: "in_1",
			payment: { transactionReference: "pi_1", methodType: "card", cardBrand: "mastercard", cardLast4: "4444" },
			paidAt: new Date(Date.UTC(2027, 0, 15, 9, 0, 0)),
			totalEurMinor: 1205,
		});
		expect(doc.paymentMethod).toEqual({ type: "card", label: "Банкова карта / Card (MASTERCARD •••• 4444), Stripe" });
		expect(doc.totalEur).toBe("12.05");
		expect(doc.qrPayload).toBe("RF0001234**in_1*pi_1*2027-01-15*11:00:00*12.05");
	});

	it("records the order's Stripe discount for Прил. 38 ord_disc, and nothing when there was none", () => {
		const base = {
			eshopNumber: "RF0001234",
			orderNumber: "in_1",
			payment: { transactionReference: "pi_1", methodType: "card", cardBrand: null, cardLast4: null },
			paidAt: new Date(Date.UTC(2027, 0, 15, 9, 0, 0)),
			totalEurMinor: 3600,
		};
		expect(buildEshopDocument({ ...base, discountEurMinor: 500 }).discountEur).toBe("5.00");
		expect(buildEshopDocument({ ...base, discountEurMinor: 0 })).not.toHaveProperty("discountEur");
		expect(buildEshopDocument(base)).not.toHaveProperty("discountEur");
		expect(discountMinor({ total_discount_amounts: [{ amount: 300, discount: "di_1" }, { amount: 200, discount: "di_2" }] })).toBe(500);
		expect(discountMinor({ total_discount_amounts: null })).toBe(0);
		expect(discountMinor({})).toBe(0);
	});

	it("labels a card with no details, and another method by its type", () => {
		expect(paymentMethodLabel({ methodType: "card", cardBrand: null, cardLast4: null })).toBe("Банкова карта / Card, Stripe");
		expect(paymentMethodLabel({ methodType: "sepa_debit", cardBrand: null, cardLast4: null })).toBe("sepa_debit, Stripe");
	});
});

describe("stripePaymentLookup", () => {
	/** A reader whose one list call answers `data`. */
	function reader(data: InvoicePaymentLike[]) {
		const list = vi.fn(async () => ({ data }));
		const r: InvoicePaymentsReader = { invoicePayments: { list } };
		return Object.assign(r, { list });
	}

	it("reads the PaymentIntent and its charge's card from the paid invoice payment", async () => {
		const r = reader([
			{
				status: "paid",
				payment: {
					payment_intent: {
						id: "pi_9",
						latest_charge: { id: "ch_9", payment_method_details: { type: "card", card: { brand: "visa", last4: "4242" } } },
					},
				},
			},
		]);
		await expect(stripePaymentLookup(r)("in_9")).resolves.toEqual({
			transactionReference: "pi_9",
			methodType: "card",
			cardBrand: "visa",
			cardLast4: "4242",
		});
		expect(r.list).toHaveBeenCalledWith(expect.objectContaining({ invoice: "in_9", status: "paid" }));
	});

	it("falls back to a charge with no PaymentIntent, and answers null with no paid payment", async () => {
		await expect(
			stripePaymentLookup(reader([{ status: "paid", payment: { charge: "ch_1" } }]))("in_1"),
		).resolves.toMatchObject({ transactionReference: "ch_1" });
		await expect(stripePaymentLookup(reader([{ status: "open", payment: { payment_intent: "pi_1" } }]))("in_1")).resolves.toBeNull();
	});
});

describe("the QR code", () => {
	const payload = "RF0001234*in_consumer_BG*pi_test_1*2027-01-15*11:00:00*66.00";

	it("is a square matrix with the three finder patterns, and the same payload gives the same matrix", () => {
		const m = qrMatrix(payload);
		// 58 bytes in byte mode at error correction M fit version 4: 33 × 33 modules.
		expect(m).toHaveLength(33);
		expect(m.every((row) => row.length === 33)).toBe(true);
		for (const [r, c] of [
			[0, 0],
			[0, 26],
			[26, 0],
		]) {
			expect(m[r][c] && m[r][c + 6] && m[r + 6][c] && m[r + 6][c + 6]).toBe(true);
			expect(m[r + 1][c + 1]).toBe(false);
			expect(m[r + 3][c + 3]).toBe(true);
		}
		expect(qrMatrix(payload)).toEqual(m);
	});

	it("draws one unit square per dark module, at least 18 mm wide", () => {
		const path = qrPath([
			[true, false],
			[false, true],
		]);
		expect(path).toBe("M0 0h1v1h-1zM1 1h1v1h-1z");
		expect((QR_PRINT_SIZE_PT / 72) * 25.4).toBeGreaterThanOrEqual(18);
	});

	it("refuses a payload that is not printable ASCII", () => {
		expect(() => qrMatrix("поръчка")).toThrow();
	});
});

describe("the supplier's VAT status on a day", () => {
	const profile = { vatRegistered: false, vatNumber: "BG208913663", vatRegisteredFrom: "2026-12-01" };

	it("is registered from the registration date, whatever the commerce switch says", () => {
		expect(registeredOn(profile, "2026-11-30")).toBe(false);
		expect(registeredOn(profile, "2026-12-01")).toBe(true);
		expect(registeredOn({ ...profile, vatRegistered: true }, "2026-11-30")).toBe(false);
	});

	it("falls back to the commerce switch when no date is recorded", () => {
		expect(registeredOn({ vatRegistered: false }, "2027-01-15")).toBe(false);
		expect(registeredOn({ vatRegistered: true }, "2027-01-15")).toBe(true);
	});

	it("prints the VAT number only on a registered day", () => {
		expect(supplierFactsOn(profile, "2026-11-30")).toEqual({ vatRegistered: false, vatNumber: null });
		expect(supplierFactsOn(profile, "2026-12-01")).toEqual({ vatRegistered: true, vatNumber: "BG208913663" });
	});
});
