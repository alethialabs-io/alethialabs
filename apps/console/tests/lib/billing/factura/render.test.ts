// @vitest-environment node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #7368: the golden render of an EUR and a USD фактура. The text half compares every printed string,
// in order, against golden/factura-{eur,usd}.txt: the PDF component prints the layout's strings and
// nothing else, so a change to what the document says shows up as a diff of those files. The byte
// half renders the real PDF with the vendored Cyrillic font and checks it is a PDF and that the same
// snapshot renders the same bytes, which is what the SHA-256 stored beside each row relies on.
//
// It runs in the node environment on purpose: under jsdom, @react-pdf resolves its browser build,
// whose output here was a file that starts with %PDF- and does not open (a corrupt deflate stream).
// The console renders on the server, in Node, so that is the build under test; `inflatesCleanly`
// is the check that would have caught the corrupt file.
//
// An intended change to the document: regenerate the golden file with UPDATE_GOLDEN=1 (see
// golden-helper.ts) and review its diff in the same PR.

import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { renderFacturaPdf } from "@/lib/billing/factura/document";
import { facturaLayout, layoutText } from "@/lib/billing/factura/layout";
import { buildEshopDocument, buildFacturaSnapshot } from "@/lib/billing/factura/snapshot";
import { GROUND_EU_REVERSE_CHARGE, GROUND_OUTSIDE_SCOPE } from "@/lib/billing/factura/vat-treatment";
import { USD_RATE, paidInvoice } from "./fixtures";
import { expectGolden } from "./golden-helper";

/** The snapshot of фактура 0000000001 for the fixture invoice in `currency`. */
function snapshotIn(currency: "eur" | "usd") {
	return buildFacturaSnapshot(paidInvoice({ currency }), {
		number: "0000000001",
		issueDate: "2027-01-16",
		chargeableDate: "2027-01-15",
		noVatGround: "чл. 113, ал. 9 ЗДДС",
		eurRate: currency === "usd" ? USD_RATE : null,
	});
}

/**
 * True when every compressed stream in the PDF inflates. A PDF whose streams do not decode will not
 * open, however its first bytes look.
 */
function inflatesCleanly(pdf: Uint8Array): { streams: number; ok: boolean } {
	const buf = Buffer.from(pdf);
	let streams = 0;
	let at = 0;
	for (;;) {
		const dict = buf.indexOf("/FlateDecode", at);
		if (dict < 0) break;
		const start = buf.indexOf("stream", dict);
		const end = buf.indexOf("endstream", start);
		if (start < 0 || end < 0) return { streams, ok: false };
		const bodyStart = start + "stream".length + (buf[start + 6] === 0x0d ? 2 : 1);
		try {
			inflateSync(buf.subarray(bodyStart, end), { finishFlush: 2 });
		} catch {
			return { streams, ok: false };
		}
		streams++;
		at = end;
	}
	return { streams, ok: true };
}

/** Lower-case hex SHA-256. */
function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

describe("фактура golden render", () => {
	it("prints the EUR фактура exactly as golden/factura-eur.txt, with no conversion block", { repeats: 30 }, () => {
		const text = layoutText(facturaLayout(snapshotIn("eur")));
		expectGolden(`${text}\n`, "factura-eur.txt");
		expect(text).not.toContain("Курс");
	});

	it("prints the USD фактура exactly as golden/factura-usd.txt, with the EUR equivalent and rate", { repeats: 30 }, () => {
		const text = layoutText(facturaLayout(snapshotIn("usd")));
		expectGolden(`${text}\n`, "factura-usd.txt");
		expect(text).toContain("Данъчна основа в EUR / Taxable amount in EUR: €50.60");
	});

	it("renders a PDF, and the same snapshot renders the same bytes", async () => {
		for (const currency of ["eur", "usd"] as const) {
			const a = await renderFacturaPdf(snapshotIn(currency));
			const b = await renderFacturaPdf(snapshotIn(currency));
			expect(new TextDecoder().decode(a.subarray(0, 5))).toBe("%PDF-");
			expect(new TextDecoder().decode(a.subarray(-6)).trim()).toBe("%%EOF");
			const check = inflatesCleanly(a);
			expect(check.ok).toBe(true);
			expect(check.streams).toBeGreaterThan(2);
			expect(sha256(a)).toBe(sha256(b));
		}
	}, 30_000);

	it("renders different bytes for a different фактура", async () => {
		const eur = await renderFacturaPdf(snapshotIn("eur"));
		const usd = await renderFacturaPdf(snapshotIn("usd"));
		expect(sha256(eur)).not.toBe(sha256(usd));
	}, 30_000);
});

/**
 * A registered supplier's фактура (from 2026-12-01) to a Bulgarian consumer, paid by card: VAT at 20%
 * with the tax group per line, the supplier's VAT number, and the Н-18 чл. 52о block with its QR code.
 */
function registeredSnapshot() {
	const inv = paidInvoice({
		id: "in_test_1",
		customer_name: "Jane Doe",
		customer_address: { line1: "ул. Шипка 1", line2: null, city: "София", postal_code: "1000", state: null, country: "BG" },
		customer_tax_ids: [],
		total: 6600,
		total_excluding_tax: 5500,
	});
	return buildFacturaSnapshot(inv, {
		number: "0000000007",
		issueDate: "2027-01-15",
		chargeableDate: "2027-01-15",
		noVatGround: "",
		eurRate: null,
		registered: {
			vat: { treatment: "domestic", ratePercent: 20, ground: null },
			supplierVatNumber: "BG208913663",
			vatMinor: 1100,
			eshop: buildEshopDocument({
				eshopNumber: "RF0001234",
				orderNumber: "in_test_1",
				payment: { transactionReference: "pi_test_1", methodType: "card", cardBrand: "visa", cardLast4: "4242" },
				paidAt: new Date(Date.UTC(2027, 0, 15, 9, 0, 0)),
				totalEurMinor: 6600,
			}),
		},
	});
}

describe("a registered supplier's фактура (the Н-18 чл. 52о document)", () => {
	it("prints exactly as golden/factura-registered-bg.txt: VAT per line, tax group, e-shop block, QR payload", { repeats: 30 }, () => {
		const text = layoutText(facturaLayout(registeredSnapshot()));
		expectGolden(`${text}\n`, "factura-registered-bg.txt");
		expect(text).toContain("ДДС № / VAT No.: BG208913663");
		expect(text).toContain("QR: RF0001234**in_test_1*pi_test_1*2027-01-15*11:00:00*66.00");
	});

	it("renders a PDF with the QR code, the same bytes every time", async () => {
		const a = await renderFacturaPdf(registeredSnapshot());
		const b = await renderFacturaPdf(registeredSnapshot());
		expect(new TextDecoder().decode(a.subarray(0, 5))).toBe("%PDF-");
		expect(inflatesCleanly(a).ok).toBe(true);
		expect(sha256(a)).toBe(sha256(b));
	}, 30_000);
});

/** A registered supplier's reverse-charge фактура to a German business, paid by card, in USD. */
function reverseChargeSnapshot() {
	return buildFacturaSnapshot(paidInvoice({ currency: "usd" }), {
		number: "0000000008",
		issueDate: "2027-01-15",
		chargeableDate: "2027-01-15",
		noVatGround: "",
		eurRate: USD_RATE,
		registered: {
			vat: { treatment: "eu_reverse_charge", ratePercent: 0, ground: GROUND_EU_REVERSE_CHARGE },
			supplierVatNumber: "BG208913663",
			vatMinor: 0,
			eshop: buildEshopDocument({
				eshopNumber: "RF0001234",
				orderNumber: "in_test_1",
				payment: { transactionReference: "pi_test_1", methodType: "card", cardBrand: "visa", cardLast4: "4242" },
				paidAt: new Date(Date.UTC(2027, 0, 15, 9, 0, 0)),
				totalEurMinor: 5060,
			}),
		},
	});
}

describe("a reverse-charge фактура (ЗДДС чл. 114, ал. 4)", () => {
	it("prints exactly as golden/factura-reverse-charge.txt: the group with no rate, no VAT amount anywhere, the ground", { repeats: 30 }, () => {
		const text = layoutText(facturaLayout(reverseChargeSnapshot()));
		expectGolden(`${text}\n`, "factura-reverse-charge.txt");
		expect(text).toContain("обратно начисляване");
		expect(text).not.toContain("(0%)");
		expect(text).not.toMatch(/ДДС[^\n]*: (€|\$)0\.00/);
		expect(text).not.toContain("| $0.00 |");
	});

	it("prints an outside-scope document the same way, so it does not read as zero-rated", () => {
		const s = { ...reverseChargeSnapshot(), vatTreatment: "outside_scope" as const, noVatGround: GROUND_OUTSIDE_SCOPE };
		const layout = facturaLayout(s);
		expect(layout.table.rows[0]?.[4]).toBe("А");
		expect(layout.table.rows[0]?.[5]).toBe("—");
		expect(layout.totals[1]?.value).toBe("—");
		expect(layout.eur?.totals[1]?.value).toBe("—");
	});

	it("still prints the rate and the VAT of a domestic document", () => {
		const layout = facturaLayout(registeredSnapshot());
		expect(layout.table.rows[0]?.[4]).toBe("Б (20%)");
		expect(layout.table.rows[0]?.[5]).toBe("€11.00");
		expect(layout.totals[1]?.value).toBe("€11.00");
	});
});

/**
 * The font size and baseline (points from the top of the page) of every text run on the first page,
 * in drawing order. @react-pdf places each line by translating to its box (`1 0 0 1 x y cm`) inside
 * nested `q`/`Q` save/restore pairs and then sets the font (`/Fn size Tf`); the baseline is the sum of
 * the translations in force at that point. Only pure translations are summed: the page's y-flip and
 * each run's local flip are not translations of the line box.
 */
function textRuns(pdf: Uint8Array): { size: number; baseline: number }[] {
	const buf = Buffer.from(pdf);
	let at = 0;
	for (;;) {
		const dict = buf.indexOf("/FlateDecode", at);
		if (dict < 0) return [];
		const start = buf.indexOf("stream", dict);
		const end = buf.indexOf("endstream", start);
		at = end;
		const bodyStart = start + "stream".length + (buf[start + 6] === 0x0d ? 2 : 1);
		let content: string;
		try {
			content = inflateSync(buf.subarray(bodyStart, end), { finishFlush: 2 }).toString("latin1");
		} catch {
			continue;
		}
		if (!content.includes(" Tf")) continue;
		const runs: { size: number; baseline: number }[] = [];
		const saved: number[] = [];
		let y = 0;
		for (const op of content.split("\n")) {
			if (op === "q") saved.push(y);
			else if (op === "Q") y = saved.pop() ?? 0;
			const move = /^1 0 0 1 \S+ (\S+) cm$/.exec(op);
			if (move) y += Number(move[1]);
			const font = /^\/F\d+ (\S+) Tf$/.exec(op);
			if (font) runs.push({ size: Number(font[1]), baseline: y });
		}
		return runs;
	}
}

/**
 * The gap between the last line of the 16 pt title and the 12 pt number line under it, and the
 * spacing between the title's own lines when it wraps.
 */
function titleGeometry(pdf: Uint8Array) {
	const runs = textRuns(pdf);
	const titleLines = [...new Set(runs.filter((r) => r.size === 16).map((r) => r.baseline))].sort((a, b) => a - b);
	const numberLine = runs.find((r) => r.size === 12)?.baseline ?? Number.NaN;
	const lastTitle = titleLines.at(-1) ?? Number.NaN;
	const spacings = titleLines.slice(1).map((b, i) => b - (titleLines[i] ?? b));
	return { titleLines, gap: numberLine - lastTitle, spacings };
}

// "ФАКТУРА / Invoice" overprinted "№ 0000000001" in a real issued фактура: the page's unitless line
// height reached the 16 pt title as 12.15 resolved points, so the title's line box was shorter than its
// glyphs and the number line started inside them (baseline gap 7.9 pt). Measured on the rendered PDF,
// not on the style object, because the defect was in how @react-pdf inherits the value.
describe("the фактура's title does not overprint its number", () => {
	// The number's glyphs rise up to its font size above its baseline; the title's descenders reach a
	// quarter of its size below its own. The gap must clear both.
	const CLEARANCE = 12 + 16 / 4;

	it.each([
		["the фактура", snapshotIn("eur")],
		["the USD фактура", snapshotIn("usd")],
		["a registered supplier's document", registeredSnapshot()],
		["a credit note", { ...snapshotIn("eur"), documentName: "КРЕДИТНО ИЗВЕСТИЕ", original: { number: "0000000001", issueDate: "2027-01-16" } }],
	])("%s: the number line clears the title", async (_name, s) => {
		const g = titleGeometry(await renderFacturaPdf(s));
		expect(g.titleLines).toHaveLength(1);
		expect(g.gap).toBeGreaterThanOrEqual(CLEARANCE);
	}, 30_000);

	it("a title long enough to wrap keeps its lines apart and still clears the number", async () => {
		const s = { ...snapshotIn("eur"), documentName: "КРЕДИТНО ИЗВЕСТИЕ ".repeat(4).trim() };
		const g = titleGeometry(await renderFacturaPdf(s));
		expect(g.titleLines.length).toBeGreaterThan(1);
		for (const spacing of g.spacings) expect(spacing).toBeGreaterThanOrEqual(16);
		expect(g.gap).toBeGreaterThanOrEqual(CLEARANCE);
	}, 30_000);
});
