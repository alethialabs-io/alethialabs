// @vitest-environment node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The console's half of the Наредба Н-18 Прил. 38 audit file, end to end: `factura` rows as the issuer
// writes them (a Bulgarian consumer, an EU business under reverse charge, a discounted two-seat order,
// a credit note and a manual фактура) become audit-orders-M.json; joined with a books Stripe feed it
// becomes audit-M.json; @repo/nra builds the XML and it validates against the NRA's official
// dex_audit.xsd. Every company, order and amount is invented.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LEGAL_ENTITY } from "@repo/legal";
import { assembleAuditInput, type AuditFeed, auditOrdersFileSchema, buildAuditFile } from "@repo/nra";
import { validateAgainstXsd } from "@repo/nra/xsd";
import { describe, expect, it } from "vitest";
import { buildEshopDocument, supplierParty } from "@/lib/billing/factura/snapshot";
import { auditOrdersFromFacturi, auditOrdersJson, ESHOP_DOMAIN } from "@/lib/billing/nra/sales-documents";
import type { Factura } from "@/lib/db/schema";
import type { FacturaLine, FacturaParty, FacturaSnapshot } from "@/types/jsonb.types";

/** The NRA's official schema, committed in packages/nra (tests/dex-audit/README.md says where from). */
const XSD = readFileSync(join(__dirname, "../../../../../../packages/nra/tests/dex-audit/dex_audit.xsd"), "utf8");

/** A recipient in `country`, with a VAT number when given. */
function party(name: string, country: string, vat: string | null = null): FacturaParty {
	return { name, addressLines: ["Street 1"], country, identifiers: vat ? [{ label: "ДДС № / VAT No.", value: vat }] : [] };
}

/** A line of `quantity` × `unitMinor` euro cents at `rate` percent. */
function line(description: string, quantity: number, unitMinor: number, rate: number): FacturaLine {
	const amountMinor = quantity * unitMinor;
	return {
		description,
		quantity,
		unitAmountMinor: unitMinor,
		amountMinor,
		periodStart: "2027-01-01",
		periodEnd: "2027-01-31",
		taxGroup: rate === 0 ? "А" : "Б",
		vatRatePercent: rate,
		vatMinor: Math.round((amountMinor * rate) / 100),
	};
}

/** What one fixture document is made from. */
interface Doc {
	number: string;
	day: string;
	recipient: FacturaParty;
	lines: FacturaLine[];
	discountMinor?: number;
	vatMinor: number;
	kind?: Factura["kind"];
	source?: Factura["source"];
	eshop?: boolean;
	currency?: string;
	eshopNumber?: string;
}

/** A `factura` row as the issuer writes it. */
function row(d: Doc): Factura {
	const listNet = d.lines.reduce((s, l) => s + l.amountMinor, 0);
	const taxBase = listNet - (d.discountMinor ?? 0);
	const total = taxBase + d.vatMinor;
	const order = `in_${d.number}`;
	const pi = `pi_${d.number}`;
	const eshop =
		d.eshop === false
			? null
			: buildEshopDocument({
					eshopNumber: d.eshopNumber ?? LEGAL_ENTITY.eShopRegistrationNumber,
					orderNumber: order,
					payment: { transactionReference: pi, methodType: "card", cardBrand: "visa", cardLast4: "4242" },
					paidAt: new Date(`${d.day}T09:30:00Z`),
					totalEurMinor: total,
					discountEurMinor: d.discountMinor,
				});
	const kind = d.kind ?? "invoice";
	const snapshot: FacturaSnapshot = {
		version: 1,
		documentName: kind === "credit_note" ? "КРЕДИТНО ИЗВЕСТИЕ" : "ФАКТУРА",
		number: d.number,
		issueDate: d.day,
		chargeableDate: d.day,
		supplier: supplierParty(LEGAL_ENTITY.vatNumber),
		recipient: d.recipient,
		lines: d.lines,
		currency: d.currency ?? "EUR",
		taxBaseMinor: taxBase,
		vatMinor: d.vatMinor,
		totalMinor: total,
		noVatGround: d.vatMinor === 0 ? "чл. 21, ал. 2 ЗДДС" : null,
		eurEquivalent: null,
		original: kind === "credit_note" ? { number: "0000000201", issueDate: "2027-01-04" } : null,
		stripeInvoiceNumber: null,
		source: d.source ?? "stripe",
		eshop: kind === "invoice" && (d.source ?? "stripe") === "stripe" ? eshop : null,
	};
	return {
		id: `id-${d.number}`,
		organizationId: "00000000-0000-4000-8000-000000000000",
		source: d.source ?? "stripe",
		number: d.number,
		kind,
		originalFacturaId: null,
		stripeInvoiceId: d.source === "manual" ? null : order,
		stripeRefundId: kind === "credit_note" ? `re_${d.number}` : null,
		issueDate: d.day,
		chargeableDate: d.day,
		snapshot,
		manualKey: d.source === "manual" ? `paddle-market:${d.number}` : null,
		orderNumber: snapshot.eshop ? order : null,
		transactionReference: snapshot.eshop ? pi : null,
		paymentMethod: snapshot.eshop ? "card" : null,
		viesEvidence: null,
		pdfKey: null,
		pdfSha256: null,
		createdAt: new Date(`${d.day}T12:00:00Z`),
	};
}

/** January 2027: 0000000201–0000000205 after 0000000200. */
const JANUARY: Factura[] = [
	row({ number: "0000000201", day: "2027-01-04", recipient: party("Иван Петров", "BG"), lines: [line("Alethia Pro — абонамент, месечен", 1, 2900, 20)], vatMinor: 580 }),
	row({ number: "0000000202", day: "2027-01-06", recipient: party("Beispiel GmbH", "DE", "DE123456789"), lines: [line("Alethia Pro, monthly", 1, 9900, 0)], vatMinor: 0 }),
	row({
		number: "0000000203",
		day: "2027-01-12",
		recipient: party("Мария Иванова", "BG"),
		lines: [line("Alethia Pro — 2 места", 2, 2500, 20)],
		discountMinor: 1000,
		vatMinor: 800,
	}),
	row({ number: "0000000204", day: "2027-01-20", kind: "credit_note", recipient: party("Иван Петров", "BG"), lines: [line("Връщане", 1, 1000, 20)], vatMinor: 200, eshop: false }),
	row({ number: "0000000205", day: "2027-01-31", source: "manual", recipient: party("Paddle.com Market Ltd", "GB"), lines: [line("Marketplace sales, January", 1, 12345, 0)], vatMinor: 0, eshop: false }),
];

/** The books' feed for January: three payments and the refund of 0000000201's order. */
const FEED: AuditFeed = {
	version: 1,
	month: "2027-01",
	payments: [
		{ orderNumber: "in_0000000201", transactionRef: "pi_0000000201", date: "2027-01-04" },
		{ orderNumber: "in_0000000202", transactionRef: "pi_0000000202", date: "2027-01-06" },
		{ orderNumber: "in_0000000203", transactionRef: "pi_0000000203", date: "2027-01-12" },
	],
	refunds: [{ orderNumber: "in_0000000201", amountEur: "12.00", date: "2027-01-20", method: "card" }],
	problems: [],
};

/** January's audit-orders file, or a thrown list of problems. */
function january() {
	const r = auditOrdersFromFacturi("2027-01", JANUARY, "0000000200");
	if (!r.ok) throw new Error(r.problems.join("; "));
	return auditOrdersFileSchema.parse(r.value);
}

describe("auditOrdersFromFacturi", () => {
	it("reports each чл. 52о фактура as an order and every other number with its reason", () => {
		const orders = january();
		expect(orders.shop).toEqual({ eik: "208913663", vatNumber: "BG208913663", eShopNumber: "RF0008781", domain: ESHOP_DOMAIN, type: 1 });
		expect(orders.previousNumber).toBe("0000000200");
		expect(orders.documents.map((d) => [d.number, d.orderNumber, d.orderDate, d.transactionRef, d.paymentMethod, d.treatment, d.discountEur, d.vatEur, d.totalEur])).toEqual([
			["0000000201", "in_0000000201", "2027-01-04", "pi_0000000201", "stripe", "bg_vat_20", "0", "5.80", "34.80"],
			["0000000202", "in_0000000202", "2027-01-06", "pi_0000000202", "stripe", "eu_b2b_services_21_2", "0", "0.00", "99.00"],
			["0000000203", "in_0000000203", "2027-01-12", "pi_0000000203", "stripe", "bg_vat_20", "10.00", "8.00", "48.00"],
		]);
		// The discounted order: two seats at list price, with the VAT on the list amount (art_vat).
		expect(orders.documents[2]?.lines).toEqual([
			{ name: "Alethia Pro — 2 места", quantity: "2", unitPriceEur: "25.00", netEur: "50.00", vatEur: "10.00", taxGroup: "Б" },
		]);
		expect(orders.otherNumbers).toEqual([
			{ number: "0000000204", reason: "credit note to 0000000201" },
			{ number: "0000000205", reason: "manual фактура" },
		]);
	});

	it("refuses a чл. 52о document it cannot report truthfully, naming each", () => {
		const usd = row({ number: "0000000301", day: "2027-01-04", currency: "USD", recipient: party("A", "BG"), lines: [line("x", 1, 1000, 20)], vatMinor: 200 });
		const foreign = row({ number: "0000000302", day: "2027-01-04", eshopNumber: "RF0000001", recipient: party("B", "BG"), lines: [line("x", 1, 1000, 20)], vatMinor: 200 });
		const negative = row({ number: "0000000303", day: "2027-01-04", recipient: party("C", "BG"), lines: [line("x", 1, 3000, 20), line("proration", 1, -1000, 20)], vatMinor: 400 });
		const r = auditOrdersFromFacturi("2027-01", [usd, foreign, negative], null);
		expect(r.ok).toBe(false);
		const text = r.ok ? "" : r.problems.join("\n");
		expect(text).toContain("0000000301: in USD");
		expect(text).toContain("0000000302: prints e-shop number RF0000001");
		expect(text).toContain("0000000303 line 2: a negative line");
	});

	it("writes JSON that parses back to the same file", () => {
		const orders = january();
		expect(JSON.parse(new TextDecoder().decode(auditOrdersJson(orders)))).toEqual(orders);
	});
});

describe("the export plus the books feed builds a schema-valid Прил. 38 file", () => {
	it("joins, builds and validates against dex_audit.xsd", async () => {
		const joined = assembleAuditInput(january(), FEED, { creationDate: "2027-02-03" });
		if (!joined.ok) throw new Error(joined.problems.join("; "));
		expect(joined.warnings).toEqual([]);
		const built = buildAuditFile(joined.value);
		if (built.status !== "file") throw new Error(JSON.stringify(built));
		expect(built.fileName).toBe("audit-RF0008781-2027-01.xml");
		expect(built.totals).toMatchObject({ orders: 3, net: 16800, discount: 1000, vat: 1380, gross: 18180, refunds: 1, refunded: 1200 });
		expect(built.utf8Xml).toContain("<ord_n>in_0000000203</ord_n>");
		expect(built.utf8Xml).toContain("<trans_n>pi_0000000203</trans_n>");
		expect(built.utf8Xml).toContain("<domain_name>alethialabs.io</domain_name>");
		const check = await validateAgainstXsd(built.utf8Xml, XSD);
		expect(check.errors).toEqual([]);
		expect(check.valid).toBe(true);
	});
});
