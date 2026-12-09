// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The join of the console's audit-orders-M.json and the books' audit-feed.json into audit-M.json
// (audit-orders.ts): a joined month builds a file valid against the official dex_audit.xsd; a feed
// with a problem, or two halves of different months, are refused; a payment and a document that do
// not meet are warned about, not refused. Every order and amount is invented.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildAuditFile } from "../src/audit";
import { type AuditFeed, type AuditOrdersFile, assembleAuditInput, auditLineOf, auditOrdersFileSchema, parseAuditFeed, parseAuditOrders } from "../src/audit-orders";
import { validateAgainstXsd } from "../src/xsd";

/** The official schema (tests/dex-audit/README.md). */
const XSD = readFileSync(join(__dirname, "dex-audit", "dex_audit.xsd"), "utf8");

/** February 2027 as the console export writes it: two orders, a credit note between them. */
const ORDERS: AuditOrdersFile = {
	version: 1,
	month: "2027-02",
	shop: { eik: "208913663", vatNumber: "BG208913663", eShopNumber: "RF0008781", domain: "alethialabs.io", type: 1 },
	previousNumber: "0000000410",
	documents: [
		{
			number: "0000000411",
			issueDate: "2027-02-02",
			orderNumber: "in_feb_1",
			orderDate: "2027-02-02",
			transactionRef: "pi_feb_1",
			paymentMethod: "stripe",
			treatment: "bg_vat_20",
			lines: [auditLineOf("Alethia Pro — абонамент, месечен", 1, 2900, "Б")],
			discountEur: "0",
			vatEur: "5.80",
			totalEur: "34.80",
		},
		{
			number: "0000000413",
			issueDate: "2027-02-27",
			orderNumber: "in_feb_2",
			orderDate: "2027-02-27",
			transactionRef: "pi_feb_2",
			paymentMethod: "stripe",
			treatment: "eu_b2b_services_21_2",
			// Three seats for 100.00 do not divide to the cent: reported as one unit of the whole amount.
			lines: [auditLineOf("Alethia Pro, 3 seats", 3, 10000, "А")],
			discountEur: "0",
			vatEur: "0.00",
			totalEur: "100.00",
		},
	],
	otherNumbers: [{ number: "0000000412", reason: "credit note to 0000000400 (order in_jan_9)" }],
};

/** The books' feed for February: both payments, and a refund of a January order. */
const FEED: AuditFeed = {
	version: 1,
	month: "2027-02",
	payments: [
		{ orderNumber: "in_feb_1", transactionRef: "pi_feb_1", date: "2027-02-02" },
		{ orderNumber: "in_feb_2", transactionRef: "pi_feb_2", date: "2027-02-27" },
	],
	refunds: [{ orderNumber: "in_jan_9", amountEur: "20.00", date: "2027-02-10", method: "card" }],
	problems: [],
};

/** The parsed orders file. */
const orders = () => auditOrdersFileSchema.parse(ORDERS);

describe("auditLineOf", () => {
	it("keeps quantity × unit price exact, and puts the group's VAT on the list amount", () => {
		expect(auditLineOf("a", 2, 5000, "Б")).toEqual({ name: "a", quantity: "2", unitPriceEur: "25.00", netEur: "50.00", vatEur: "10.00", taxGroup: "Б" });
		expect(auditLineOf("b", 3, 10000, "А")).toEqual({ name: "b", quantity: "1", unitPriceEur: "100.00", netEur: "100.00", vatEur: "0.00", taxGroup: "А" });
	});
});

describe("assembleAuditInput", () => {
	it("joins the two halves into a file that validates against dex_audit.xsd", async () => {
		const joined = assembleAuditInput(orders(), FEED, { creationDate: "2027-03-02" });
		if (!joined.ok) throw new Error(joined.problems.join("; "));
		expect(joined.warnings).toEqual([]);
		expect(joined.input.refunds).toEqual(FEED.refunds);
		const built = buildAuditFile(joined.value);
		if (built.status !== "file") throw new Error(JSON.stringify(built));
		expect(built.dueDate).toBe("2027-03-15");
		expect(built.totals).toMatchObject({ orders: 2, net: 12900, vat: 580, gross: 13480, refunds: 1, refunded: 2000 });
		const check = await validateAgainstXsd(built.utf8Xml, XSD);
		expect(check.errors).toEqual([]);
		expect(check.valid).toBe(true);
	});

	it("refuses while the books' feed lists a problem, and two halves of different months", () => {
		const bad = assembleAuditInput(orders(), { ...FEED, month: "2027-01", problems: ["refund re_1: status pending, not succeeded"] }, { creationDate: "2027-03-02" });
		expect(bad.ok).toBe(false);
		const text = bad.ok ? "" : bad.problems.join("\n");
		expect(text).toContain("audit-orders is for 2027-02 but audit-feed is for 2027-01");
		expect(text).toContain("audit-feed: refund re_1: status pending");
	});

	it("warns, without refusing, when a payment and a document do not meet", () => {
		const first = FEED.payments[0];
		if (!first) throw new Error("fixture");
		const feed: AuditFeed = { ...FEED, payments: [first, { orderNumber: "in_feb_3", transactionRef: "pi_feb_3", date: "2027-02-28" }] };
		const joined = assembleAuditInput(orders(), feed, { creationDate: "2027-03-02" });
		expect(joined.ok).toBe(true);
		expect(joined.ok && joined.warnings).toEqual([
			"Stripe payment pi_feb_3 of 2027-02-28 (order in_feb_3) has no чл. 52о document issued in 2027-02; if its document was issued in the next month it is reported there, otherwise a document is missing",
			"document 0000000413 (order in_feb_2) has no Stripe payment in the books' feed for 2027-02; check the payment was made in the month",
		]);
	});

	it("parses both files from text, ignoring the books' extra keys and refusing an unknown one in the orders", () => {
		const feedText = JSON.stringify({ ...FEED, refundTrace: [], payments: FEED.payments.map((p) => ({ ...p, chargeId: "ch_1", balanceTransaction: "txn_1" })) });
		expect(parseAuditFeed(feedText).ok).toBe(true);
		expect(parseAuditOrders(JSON.stringify(ORDERS)).ok).toBe(true);
		const typo = parseAuditOrders(JSON.stringify({ ...ORDERS, refunds: [] }));
		expect(typo.ok).toBe(false);
	});
});
