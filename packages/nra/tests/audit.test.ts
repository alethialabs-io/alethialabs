// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Наредба Н-18 Приложение № 38 audit file. A sample month (January 2027) with a first charge, a
// renewal, a credit pack, a refund, an EU B2B reverse charge, a non-EU B2B sale and Bulgarian
// consumers is compared with a golden XML (golden/audit/2027-01.xml, the UTF-8 rendering) and
// validated against dex_audit.xsd (tests/dex-audit/README.md says where that copy came from and that
// it must be checked against nra.bg by hand). The empty month, the series' gaps and the arithmetic
// are refused or reported explicitly. Every company, order and amount is invented, except the
// filer's own ЕИК.
//
// An intended change to the file: update the golden in the same PR and review its diff against the
// XSD.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildAuditFile } from "../src/audit";
import {
	assembleAuditInput,
	type AuditFeed,
	type AuditInput,
	type AuditInputFile,
	type AuditOrdersFile,
	auditLineOf,
	auditOrdersFileSchema,
	checkAuditInput,
	parseAuditFeed,
	parseAuditOrders,
	STRIPE_PAYM,
	STRIPE_PROC_ID,
	type TaxGroup,
} from "../src/audit-input";
import { validateAgainstXsd } from "../src/xsd";

/** The schema copy the tests validate against. */
const XSD = readFileSync(join(__dirname, "dex-audit", "dex_audit.xsd"), "utf8");

/** One document as audit-M.json writes it. */
type DocFixture = AuditInputFile["documents"][number];

/** A one-line Stripe document. */
function doc(number: string, over: Partial<DocFixture> & Pick<DocFixture, "treatment" | "lines" | "totalEur">): DocFixture {
	return {
		number,
		issueDate: "2027-01-05",
		orderNumber: `in_${number}`,
		orderDate: "2027-01-05",
		transactionRef: `pi_${number}`,
		paymentMethod: "stripe",
		...over,
	};
}

/** The sample month's documents, 0000000101–0000000106 with 0000000104 a credit note. */
const SAMPLE_DOCS: DocFixture[] = [
	// First charge: a Bulgarian consumer subscribes to Pro (20 %, group Б).
	doc("0000000101", {
		issueDate: "2027-01-04",
		orderDate: "2027-01-04",
		treatment: "bg_vat_20",
		lines: [{ name: "Alethia Pro — абонамент, месечен", quantity: "1", unitPriceEur: "29.00", netEur: "29.00", vatEur: "5.80" }],
		totalEur: "34.80",
	}),
	// Renewal: a German company, reverse charge (чл. 21, ал. 2), group А.
	doc("0000000102", {
		issueDate: "2027-01-06",
		orderDate: "2027-01-06",
		treatment: "eu_b2b_services_21_2",
		lines: [{ name: "Alethia Team, monthly renewal", quantity: "1", unitPriceEur: "99.00", netEur: "99.00", vatEur: "0" }],
		totalEur: "99.00",
	}),
	// Credit pack: a US company, place of supply outside the EU, group А.
	doc("0000000103", {
		issueDate: "2027-01-12",
		orderDate: "2027-01-12",
		treatment: "outside_eu_69_2",
		lines: [{ name: "Credit pack 500 & support", quantity: "1", unitPriceEur: "50.00", netEur: "50.00", vatEur: "0.00", taxGroup: "А" }],
		totalEur: "50.00",
	}),
	// Credit pack, two of them, a Bulgarian consumer, paid by bank transfer through the shop.
	doc("0000000105", {
		issueDate: "2027-01-20",
		orderDate: "2027-01-19",
		paymentMethod: "bank_transfer",
		transactionRef: "BT-2027-0001",
		treatment: "bg_vat_20",
		lines: [{ name: "Пакет кредити 100", quantity: "2", unitPriceEur: "10.00", netEur: "20.00", vatEur: "4.00", taxGroup: "Б" }],
		totalEur: "24.00",
	}),
	// Renewal: a French consumer under the distance-selling threshold, Bulgarian VAT, with a EUR 5.00
	// coupon: the lines at list price, the coupon in ord_disc, the VAT on the discounted 30.00.
	doc("0000000106", {
		issueDate: "2027-01-31",
		orderDate: "2027-01-31",
		treatment: "bg_vat_20",
		lines: [
			{ name: "Alethia Pro, monthly renewal", quantity: "1", unitPriceEur: "29.00", netEur: "29.00", vatEur: "5.80" },
			{ name: "Extra seat, half a month", quantity: "1.5", unitPriceEur: "4.00", netEur: "6.00", vatEur: "1.20" },
		],
		discountEur: "5.00",
		totalEur: "36.00",
	}),
];

/** The sample month's input, with `over` merged on top. */
function sample(over: Partial<AuditInputFile> = {}): AuditInput {
	const raw: AuditInputFile = {
		version: 1,
		month: "2027-01",
		creationDate: "2027-02-03",
		shop: { eik: "208913663", vatNumber: "BG208913663", eShopNumber: "RF0099999", domain: "alethialabs.io" },
		stripe: { paym: 4, procId: "FIXTURE-PSP-ID Stripe Payments Europe, Limited" },
		previousNumber: "0000000100",
		documents: SAMPLE_DOCS,
		otherNumbers: [{ number: "0000000104", reason: "credit note to 0000000101" }],
		refunds: [
			// The first charge, refunded in full to the card.
			{ orderNumber: "in_0000000101", amountEur: "34.80", date: "2027-01-15", method: "card" },
			// A December order, refunded in part in January, in two steps.
			{ orderNumber: "in_0000000090", amountEur: "5.00", date: "2027-01-08", method: "card" },
			{ orderNumber: "in_0000000090", amountEur: "7.00", date: "2027-01-09", method: "card" },
		],
		...over,
	};
	const parsed = checkAuditInput(raw);
	if (!parsed.ok) throw new Error(parsed.problems.join("; "));
	return parsed.value;
}

/** The problems of a build that must be refused. */
function problemsOf(input: AuditInput): string[] {
	const r = buildAuditFile(input);
	if (r.status !== "refused") throw new Error(`expected a refusal, got ${r.status}`);
	return r.problems;
}

describe("the sample month", () => {
	it("matches the golden XML and validates against dex_audit.xsd", async () => {
		const r = buildAuditFile(sample());
		if (r.status !== "file") throw new Error(JSON.stringify(r));
		await expect(r.utf8Xml).toMatchFileSnapshot("./golden/audit/2027-01.xml");
		const v = await validateAgainstXsd(r.utf8Xml, XSD);
		expect(v.errors).toEqual([]);
		expect(v.valid).toBe(true);
	});

	it("declares windows-1251 and encodes the bytes in it", () => {
		const r = buildAuditFile(sample());
		if (r.status !== "file") throw new Error(r.status);
		expect(r.xml.startsWith('<?xml version="1.0" encoding="windows-1251"?>\n')).toBe(true);
		expect(new TextDecoder("windows-1251").decode(r.bytes)).toBe(r.xml);
		expect(r.xml.slice(r.xml.indexOf("\n"))).toBe(r.utf8Xml.slice(r.utf8Xml.indexOf("\n")));
		expect(r.fileName).toBe("audit-RF0099999-2027-01.xml");
		expect(r.dueDate).toBe("2027-02-15");
	});

	it("can declare UTF-8 instead", () => {
		const r = buildAuditFile(sample(), { encoding: "UTF-8" });
		if (r.status !== "file") throw new Error(r.status);
		expect(r.xml).toBe(r.utf8Xml);
		expect(new TextDecoder().decode(r.bytes)).toBe(r.xml);
	});

	it("totals the month per tax group, and merges two refunds of one order", () => {
		const r = buildAuditFile(sample());
		if (r.status !== "file") throw new Error(r.status);
		expect(r.totals).toEqual({
			orders: 5,
			net: 2900 + 9900 + 5000 + 2000 + (3500 - 500),
			discount: 500,
			vat: 580 + 400 + 600,
			gross: 24380,
			refunds: 2,
			refunded: 3480 + 1200,
			byTaxGroup: [
				{ group: "А", ratePercent: 0, net: 14900, vat: 0 },
				{ group: "Б", ratePercent: 20, net: 7900, vat: 1580 },
			],
		});
		expect(r.notes).toContain("order in_0000000090: refunds merged into one returned order of 12.00, dated 2027-01-09");
	});

	it("writes PAYM 2 with the POS number when the accountant picks the virtual POS", async () => {
		const r = buildAuditFile(sample({ stripe: { paym: 2, procId: null, posNumber: "POS-1" } }));
		if (r.status !== "file") throw new Error(JSON.stringify(r));
		expect(r.utf8Xml).toContain("<paym>2</paym>\n\t\t\t<pos_n>POS-1</pos_n>\n\t\t\t<trans_n>pi_0000000101</trans_n>\n\t\t</orderenum>");
		expect((await validateAgainstXsd(r.utf8Xml, XSD)).valid).toBe(true);
	});
});

describe("the empty month", () => {
	it("is no file, with the reason, never an invalid XML", () => {
		const r = buildAuditFile(sample({ documents: [], otherNumbers: [], refunds: [], previousNumber: null }));
		expect(r.status).toBe("no_file");
		if (r.status !== "no_file") return;
		expect(r.reason).toContain("requires at least one <orderenum>");
		expect(r.reason).toContain("none is due: the NRA confirmed in writing on 2026-12-02");
		expect(r.dueDate).toBe("2027-02-15");
	});

	it("names the refunds it cannot report", () => {
		const r = buildAuditFile(sample({ documents: [], otherNumbers: [], previousNumber: null }));
		if (r.status !== "no_file") throw new Error(r.status);
		expect(r.reason).toContain("2 refund(s) of 46.80 EUR");
		expect(r.reason).toContain("(in_0000000090, in_0000000101)");
	});

	it("is what the XSD itself says: an <order> without <orderenum> is invalid", async () => {
		const r = buildAuditFile(sample());
		if (r.status !== "file") throw new Error(r.status);
		const empty = r.utf8Xml.replace(/<order>[\s\S]*<\/order>/, "<order>\n\t</order>");
		expect((await validateAgainstXsd(empty, XSD)).valid).toBe(false);
	});
});

describe("the document series", () => {
	it("refuses a gap", () => {
		expect(problemsOf(sample({ otherNumbers: [] }))).toEqual([
			"the series has a gap: 0000000104 is missing between 0000000103 and 0000000105; list every number used in the month (documents, or otherNumbers with a reason)",
		]);
	});

	it("refuses a gap of several numbers", () => {
		const docs = SAMPLE_DOCS.map((d) => (d.number === "0000000106" ? { ...d, number: "0000000110" } : d));
		expect(problemsOf(sample({ documents: docs }))[0]).toContain("0000000106–0000000109 (4 numbers) are missing");
	});

	it("refuses a month that does not continue the previous one", () => {
		expect(problemsOf(sample({ previousNumber: "0000000098" }))).toEqual([
			"the month's first number is 0000000101, but the previous month ended at 0000000098: expected 0000000099",
		]);
	});

	it("refuses a number used twice", () => {
		expect(problemsOf(sample({ otherNumbers: [{ number: "0000000104", reason: "credit note" }, { number: "0000000103", reason: "manual" }] }))).toContain(
			"document number 0000000103 is used twice: order in_0000000103 and manual",
		);
	});

	it("notes, without refusing, a series whose start was not checked", () => {
		const r = buildAuditFile(sample({ previousNumber: null }));
		if (r.status !== "file") throw new Error(r.status);
		expect(r.notes[0]).toContain("0000000101) was not checked against the previous month");
	});
});

describe("refusals", () => {
	it("refuses a line whose VAT is not its group's rate", () => {
		const bad = SAMPLE_DOCS.map((d) => (d.number === "0000000102" ? { ...d, lines: [{ name: "x", quantity: "1", unitPriceEur: "99.00", netEur: "99.00", vatEur: "19.80" }], totalEur: "118.80" } : d));
		expect(problemsOf(sample({ documents: bad }))).toEqual(['document 0000000102 line 1: vatEur 19.80 is not 0 % of 99.00 (0.00) for tax group "А"']);
	});

	it("refuses a tax group that contradicts the treatment", () => {
		const wrong: TaxGroup = "А";
		const bad = SAMPLE_DOCS.map((d) => (d.number === "0000000101" ? { ...d, lines: [{ name: "x", quantity: "1", unitPriceEur: "29.00", netEur: "29.00", vatEur: "5.80", taxGroup: wrong }] } : d));
		expect(problemsOf(sample({ documents: bad }))[0]).toContain('tax group "А" disagrees with the document\'s treatment, which gives "Б"');
	});

	it("applies the configured no-VAT tax group to every line without VAT", () => {
		expect(problemsOf(sample({ taxGroups: { noVatCharged: "Б" } }))).toEqual([
			'document 0000000102 line 1: vatEur 0 is not 20 % of 99.00 (19.80) for tax group "Б"',
			'document 0000000103 line 1: tax group "А" disagrees with the document\'s treatment, which gives "Б"',
		]);
	});

	it("refuses a total that does not add up, and net that is not quantity × price", () => {
		const bad = SAMPLE_DOCS.map((d) => (d.number === "0000000105" ? { ...d, lines: [{ name: "x", quantity: "2", unitPriceEur: "10.00", netEur: "21.00", vatEur: "4.20" }], totalEur: "24.00" } : d));
		expect(problemsOf(sample({ documents: bad }))).toEqual([
			"document 0000000105 line 1: netEur 21.00 is not quantity × unitPriceEur (20.00)",
			"document 0000000105: totalEur 24.00 is not ord_total1 − ord_disc + ord_vat (21.00 − 0.00 + 4.20 = 25.20)",
		]);
	});

	it("refuses dates outside the month and a file built before the month ends", () => {
		const bad = SAMPLE_DOCS.map((d) => (d.number === "0000000101" ? { ...d, issueDate: "2026-12-31", orderDate: "2026-12-30" } : d));
		const refunds: AuditInputFile["refunds"] = [{ orderNumber: "in_0000000101", amountEur: "1.00", date: "2027-02-01", method: "card" }];
		expect(problemsOf(sample({ documents: bad, refunds, creationDate: "2027-01-31" }))).toEqual([
			"creationDate 2027-01-31 is not after 2027-01-31: the file is built once the month is over",
			"document 0000000101: issueDate 2026-12-31 is outside 2027-01",
			"refund 1 (order in_0000000101): date 2027-02-01 is outside 2027-01; a refund is reported in the month the money was returned",
		]);
	});

	it("refuses PAYM 4 without PROC_ID", () => {
		expect(problemsOf(sample({ stripe: { paym: 4, procId: null } }))[0]).toContain("PAYM 4 requires stripe.procId");
	});

	it("refuses a VAT number that is not BG + the ЕИК", () => {
		expect(problemsOf(sample({ shop: { eik: "208913663", vatNumber: "BG123456789", eShopNumber: "RF0099999", domain: "alethialabs.io" } }))).toEqual([
			'shop.vatNumber BG123456789 is not "BG" + shop.eik (208913663)',
		]);
	});

	it("refuses a discount larger than the order, and a VAT charged that is not the rate on the discounted base", () => {
		const big = SAMPLE_DOCS.map((d) => (d.number === "0000000106" ? { ...d, discountEur: "40.00", totalEur: "0.00" } : d));
		expect(problemsOf(sample({ documents: big }))[0]).toBe("document 0000000106: discountEur 40.00 is more than the order's list net (35.00)");
		const vat = SAMPLE_DOCS.map((d) => (d.number === "0000000106" ? { ...d, vatEur: "7.00", totalEur: "37.00" } : d));
		expect(problemsOf(sample({ documents: vat }))).toEqual(["document 0000000106: vatEur 7.00 is not 20 % of the discounted net 30.00 (6.00)"]);
	});
});

describe("discounts (Прил. 38: list price + ord_disc)", () => {
	it("reports the lines at list price with their pre-discount VAT, and the discount in ord_disc", () => {
		const r = buildAuditFile(sample());
		if (r.status !== "file") throw new Error(JSON.stringify(r));
		expect(r.utf8Xml).toContain(
			"<art_price>29.00</art_price>\n\t\t\t\t\t<art_vat_rate>20</art_vat_rate>\n\t\t\t\t\t<art_vat>5.80</art_vat>\n\t\t\t\t\t<art_sum>34.80</art_sum>",
		);
		expect(r.utf8Xml).toContain(
			"<ord_total1>35.00</ord_total1>\n\t\t\t<ord_disc>5.00</ord_disc>\n\t\t\t<ord_vat>6.00</ord_vat>\n\t\t\t<ord_total2>36.00</ord_total2>",
		);
	});

	it("takes the VAT Stripe charged when it is within a cent per line of the rate on the discounted base", async () => {
		const stripeRounded = SAMPLE_DOCS.map((d) => (d.number === "0000000106" ? { ...d, vatEur: "6.01", totalEur: "36.01" } : d));
		const r = buildAuditFile(sample({ documents: stripeRounded }));
		if (r.status !== "file") throw new Error(JSON.stringify(r));
		expect(r.utf8Xml).toContain("<ord_disc>5.00</ord_disc>\n\t\t\t<ord_vat>6.01</ord_vat>\n\t\t\t<ord_total2>36.01</ord_total2>");
		expect((await validateAgainstXsd(r.utf8Xml, XSD)).valid).toBe(true);
	});

	it("writes ord_disc 0.00 for an order with no discount, as before", () => {
		const r = buildAuditFile(sample());
		if (r.status !== "file") throw new Error(r.status);
		expect(r.utf8Xml).toContain("<ord_total1>29.00</ord_total1>\n\t\t\t<ord_disc>0.00</ord_disc>\n\t\t\t<ord_vat>5.80</ord_vat>\n\t\t\t<ord_total2>34.80</ord_total2>");
	});
});

describe("the configuration defaults (research: stripe-direct-open-questions-2026-12.md §1, §3, §6)", () => {
	it("codes a Stripe payment PAYM 4 with STEL as PROC_ID and no POS number, when audit-M.json says nothing", () => {
		const parsed = checkAuditInput({ ...sample(), stripe: undefined, taxGroups: undefined });
		if (!parsed.ok) throw new Error(parsed.problems.join("; "));
		expect(parsed.value.stripe).toEqual({ paym: STRIPE_PAYM, procId: STRIPE_PROC_ID, posNumber: null });
		expect(STRIPE_PAYM).toBe(4);
		expect(STRIPE_PROC_ID).toBe("Stripe Technology Europe, Limited, IE, Central Bank of Ireland ref. C187865");
		expect(parsed.value.taxGroups.noVatCharged).toBe("А");
		const r = buildAuditFile(parsed.value);
		if (r.status !== "file") throw new Error(JSON.stringify(r));
		expect(r.xml.startsWith('<?xml version="1.0" encoding="windows-1251"?>')).toBe(true);
		expect(r.utf8Xml).toContain(
			"<paym>4</paym>\n\t\t\t<trans_n>pi_0000000101</trans_n>\n\t\t\t<proc_id>Stripe Technology Europe, Limited, IE, Central Bank of Ireland ref. C187865</proc_id>",
		);
		expect(r.utf8Xml).not.toContain("<pos_n>");
	});

	it("still lets audit-M.json choose PAYM 2, and refuses PAYM 4 with PROC_ID cleared", () => {
		expect(checkAuditInput({ ...sample(), stripe: { paym: 2, procId: null, posNumber: "POS-1" } }).ok).toBe(true);
		expect(problemsOf(sample({ stripe: { paym: 4, procId: null } }))[0]).toContain("PAYM 4 requires stripe.procId");
	});
});

// ── The join of the console's audit-orders-M.json and the books' audit-feed.json (assembleAuditInput) ──
// A joined month builds a file valid against dex_audit.xsd; a feed with a problem, or two halves of
// different months, are refused; a payment and a document that do not meet are warned about.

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
const febOrders = () => auditOrdersFileSchema.parse(ORDERS);

describe("auditLineOf", () => {
	it("keeps quantity × unit price exact, and puts the group's VAT on the list amount", () => {
		expect(auditLineOf("a", 2, 5000, "Б")).toEqual({ name: "a", quantity: "2", unitPriceEur: "25.00", netEur: "50.00", vatEur: "10.00", taxGroup: "Б" });
		expect(auditLineOf("b", 3, 10000, "А")).toEqual({ name: "b", quantity: "1", unitPriceEur: "100.00", netEur: "100.00", vatEur: "0.00", taxGroup: "А" });
	});
});

describe("assembleAuditInput", () => {
	it("joins the two halves into a file that validates against dex_audit.xsd", async () => {
		const joined = assembleAuditInput(febOrders(), FEED, { creationDate: "2027-03-02" });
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
		const bad = assembleAuditInput(febOrders(), { ...FEED, month: "2027-01", problems: ["refund re_1: status pending, not succeeded"] }, { creationDate: "2027-03-02" });
		expect(bad.ok).toBe(false);
		const text = bad.ok ? "" : bad.problems.join("\n");
		expect(text).toContain("audit-orders is for 2027-02 but audit-feed is for 2027-01");
		expect(text).toContain("audit-feed: refund re_1: status pending");
	});

	it("warns, without refusing, when a payment and a document do not meet", () => {
		const first = FEED.payments[0];
		if (!first) throw new Error("fixture");
		const feed: AuditFeed = { ...FEED, payments: [first, { orderNumber: "in_feb_3", transactionRef: "pi_feb_3", date: "2027-02-28" }] };
		const joined = assembleAuditInput(febOrders(), feed, { creationDate: "2027-03-02" });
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
