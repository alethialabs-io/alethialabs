// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #7368: the order of writes when the console issues a фактура. Checks and the EUR rate come before
// a number is taken; the number and snapshot are saved together; the PDF is rendered, stored and
// attached after; a replay finds the issued row instead of issuing again; a lost race returns the
// winner's row; a PDF failure leaves the фактура issued and a replay finishes it. The database is an
// in-memory store here; tests/integration/factura-issue.test.ts runs the real one.

import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/storage", () => ({ storage: { put: vi.fn(), get: vi.fn() } }));

import {
	type FacturaPdfStorage,
	type FacturaStore,
	type IssueDeps,
	issuedFacturaFor,
	issueInSeries,
	lookupPriorVies,
	requestFactura,
	sofiaDay,
} from "@/lib/billing/factura/issue";
import { buildFacturaSnapshot } from "@/lib/billing/factura/snapshot";
import { getServiceDb } from "@/lib/db";
import type { Factura, FacturaInsert } from "@/lib/db/schema";
import { PAID_AT, USD_RATE, paidInvoice, REGISTERED_SUPPLIER } from "./fixtures";
import type { PaymentFacts } from "@/lib/billing/factura/snapshot";
import type { ViesResult } from "@/lib/billing/vies";
import type { FacturaViesPrior } from "@/types/jsonb.types";

// Only Alethia's hosted instance issues фактури (issue.ts `issuesFacturi`); every test here runs as
// that instance unless it says otherwise.
beforeEach(() => {
	vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
});
afterEach(() => {
	vi.unstubAllEnvs();
});

/** An in-memory store with a gap-free counter, recording every number it hands out. */
function memoryStore(): FacturaStore & { rows: Factura[]; last: number } {
	const rows: Factura[] = [];
	const store = {
		rows,
		last: 0,
		async findIssued(id: string) {
			return rows.find((r) => r.stripeInvoiceId === id && r.kind === "invoice") ?? null;
		},
		async issue(build: (n: string) => FacturaInsert) {
			const next = store.last + 1;
			const insert = build(String(next).padStart(10, "0"));
			if (rows.some((r) => r.stripeInvoiceId === insert.stripeInvoiceId && r.kind === insert.kind)) return null;
			store.last = next;
			const row: Factura = {
				id: `f${next}`,
				organizationId: insert.organizationId ?? null,
				source: insert.source ?? "stripe",
				manualKey: insert.manualKey ?? null,
				orderNumber: insert.orderNumber ?? null,
				transactionReference: insert.transactionReference ?? null,
				paymentMethod: insert.paymentMethod ?? null,
				viesEvidence: insert.viesEvidence ?? null,
				number: insert.number,
				kind: insert.kind,
				originalFacturaId: null,
				stripeInvoiceId: insert.stripeInvoiceId ?? null,
				stripeRefundId: null,
				issueDate: insert.issueDate,
				chargeableDate: insert.chargeableDate,
				snapshot: insert.snapshot,
				pdfKey: null,
				pdfSha256: null,
				createdAt: new Date(),
			};
			rows.push(row);
			return row;
		},
		async attachPdf(id: string, key: string, sha: string) {
			const row = rows.find((r) => r.id === id);
			if (!row || row.pdfKey) return false;
			Object.assign(row, { pdfKey: key, pdfSha256: sha });
			return true;
		},
	};
	return store;
}

/** An in-memory object store. */
function memoryStorage(): FacturaPdfStorage & { objects: Map<string, Uint8Array> } {
	const objects = new Map<string, Uint8Array>();
	return {
		objects,
		async put(_b, key, body) {
			objects.set(key, body);
		},
		async get(_b, key) {
			return objects.get(key) ?? null;
		},
	};
}

/** A renderer whose bytes depend only on the snapshot's number, like the real one on the snapshot. */
const render = vi.fn(async (s: { number: string }) => new TextEncoder().encode(`%PDF ${s.number}`));

/** Test dependencies: memory store and storage, a fixed rate, the clock at 2027-01-16. */
function deps(over: Partial<Omit<IssueDeps, "store" | "pdfStorage">> = {}) {
	return {
		store: memoryStore(),
		pdfStorage: memoryStorage(),
		rateLookup: vi.fn(async () => USD_RATE),
		render,
		supplier: { vatRegistered: false },
		now: () => new Date(Date.UTC(2027, 0, 16, 10, 0, 0)),
		...over,
	};
}

const ORG = "00000000-0000-4000-8000-000000000001";

describe("requestFactura", () => {
	it("issues an EUR фактура: number, snapshot, PDF stored and attached with its hash", async () => {
		const d = deps();
		const out = await requestFactura(paidInvoice(), ORG, d);
		expect(out.ok).toBe(true);
		if (!out.ok) return;
		expect(out.factura.number).toBe("0000000001");
		expect(out.factura.vatGround).toBe("чл. 113, ал. 9 ЗДДС");
		const [row] = d.store.rows;
		expect(row.issueDate).toBe("2027-01-16");
		expect(row.chargeableDate).toBe("2027-01-15");
		expect(row.snapshot.eurEquivalent).toBeNull();
		expect(row.pdfKey).toBe(`${ORG}/in_test_1.pdf`);
		expect(row.pdfSha256).toBe(createHash("sha256").update(out.factura.pdf).digest("hex"));
		expect(d.pdfStorage.objects.get(row.pdfKey ?? "")).toEqual(out.factura.pdf);
		expect(d.rateLookup).not.toHaveBeenCalled();
	});

	it("issues a USD фактура with the EUR equivalent at the ECB rate of the payment date", async () => {
		const d = deps();
		const out = await requestFactura(paidInvoice({ id: "in_usd", currency: "usd" }), ORG, d);
		expect(out.ok).toBe(true);
		expect(d.rateLookup).toHaveBeenCalledWith("usd", new Date(PAID_AT * 1000));
		expect(d.store.rows[0].snapshot.eurEquivalent).toEqual({
			taxBaseEurMinor: 5060,
			vatEurMinor: 0,
			rate: "0.92000000",
			rateDate: "2027-01-14",
			source: "ECB:2027-01-14",
		});
	});

	it("takes no number when no rate can be had", async () => {
		const d = deps({ rateLookup: vi.fn(async () => null) });
		const out = await requestFactura(paidInvoice({ id: "in_norate", currency: "usd" }), ORG, d);
		expect(out).toMatchObject({ ok: false, reason: "no_rate" });
		expect(d.store.last).toBe(0);
	});

	it("takes no number for an incomplete recipient, a registered supplier, or a taxed invoice", async () => {
		const d = deps();
		expect(await requestFactura(paidInvoice({ id: "a", customer_tax_ids: [] }), ORG, d)).toMatchObject({
			ok: false,
			reason: "recipient_incomplete",
		});
		// Registered (the commerce switch, no date recorded) but with no VAT number to print.
		expect(
			await requestFactura(paidInvoice({ id: "b" }), ORG, { ...d, supplier: { vatRegistered: true } }),
		).toMatchObject({ ok: false, reason: "no_vat_treatment" });
		expect(await requestFactura(paidInvoice({ id: "c", total: 6600 }), ORG, d)).toMatchObject({
			ok: false,
			reason: "vat_charged",
		});
		expect(d.store.last).toBe(0);
	});

	it("refuses an invoice with no id", async () => {
		expect(await requestFactura(paidInvoice({ id: undefined }), ORG, deps())).toMatchObject({
			ok: false,
			reason: "no_invoice_id",
		});
	});

	it("is idempotent: a replay returns the issued фактура and takes no second number", async () => {
		const d = deps();
		const first = await requestFactura(paidInvoice(), ORG, d);
		const again = await requestFactura(paidInvoice(), ORG, d);
		expect(again).toEqual(first);
		expect(d.store.last).toBe(1);
	});

	it("returns the winner's row when another issuer inserted first", async () => {
		const d = deps();
		const winner = memoryStore();
		await requestFactura(paidInvoice(), ORG, { ...d, store: winner });
		// The loser saw no row, then lost the insert.
		let looked = false;
		const loser: FacturaStore = {
			findIssued: async (id) => {
				if (!looked) {
					looked = true;
					return null;
				}
				return winner.findIssued(id);
			},
			issue: async () => null,
			attachPdf: winner.attachPdf,
		};
		const out = await requestFactura(paidInvoice(), ORG, { ...d, store: loser, pdfStorage: d.pdfStorage });
		expect(out).toMatchObject({ ok: true, factura: { number: "0000000001" } });
	});

	it("leaves the фактура issued when the PDF fails, and a replay renders and attaches it", async () => {
		const d = deps({ render: vi.fn(async () => Promise.reject(new Error("font missing"))) });
		const out = await requestFactura(paidInvoice(), ORG, d);
		expect(out).toMatchObject({ ok: false, reason: "pdf_failed" });
		expect(d.store.rows[0].number).toBe("0000000001");
		expect(d.store.rows[0].pdfKey).toBeNull();

		const replay = await requestFactura(paidInvoice(), ORG, { ...d, render });
		expect(replay).toMatchObject({ ok: true, factura: { number: "0000000001" } });
		expect(d.store.rows[0].pdfKey).not.toBeNull();
		expect(d.store.last).toBe(1);
	});

	it("refuses a stored PDF whose hash does not match", async () => {
		const d = deps();
		await requestFactura(paidInvoice(), ORG, d);
		d.pdfStorage.objects.set(`${ORG}/in_test_1.pdf`, new TextEncoder().encode("tampered"));
		expect(await requestFactura(paidInvoice(), ORG, d)).toMatchObject({ ok: false, reason: "pdf_integrity" });
	});

	it("re-renders a PDF missing from storage when the render reproduces the recorded hash", async () => {
		const d = deps();
		await requestFactura(paidInvoice(), ORG, d);
		d.pdfStorage.objects.clear();
		expect(await requestFactura(paidInvoice(), ORG, d)).toMatchObject({ ok: true });
		expect(d.pdfStorage.objects.size).toBe(1);
	});

	it("says store_failed, and issues nothing, when the transaction fails", async () => {
		const d = deps();
		const out = await requestFactura(paidInvoice(), ORG, {
			...d,
			store: { ...d.store, issue: async () => Promise.reject(new Error("db down")) },
		});
		expect(out).toMatchObject({ ok: false, reason: "store_failed" });
	});

	it("shares one issue between concurrent callers for the same invoice", async () => {
		const d = deps();
		const [a, b] = await Promise.all([requestFactura(paidInvoice(), ORG, d), requestFactura(paidInvoice(), ORG, d)]);
		expect(a).toEqual(b);
		expect(d.store.last).toBe(1);
	});
});

describe("only Alethia's hosted instance is the supplier", () => {
	it.each([["self-managed"], [""]])("issues nothing and takes no number when the mode is %j", async (mode) => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", mode);
		const d = deps();
		const out = await requestFactura(paidInvoice({ id: `in_${mode || "unset"}`, currency: "usd" }), ORG, d);
		expect(out).toMatchObject({ ok: false, reason: "not_supplier" });
		expect(d.store.last).toBe(0);
		expect(d.store.rows).toHaveLength(0);
		expect(d.rateLookup).not.toHaveBeenCalled();
		expect(d.pdfStorage.objects.size).toBe(0);
	});

	it("issueInSeries refuses before it opens a transaction, so no number is taken", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "self-managed");
		vi.mocked(getServiceDb).mockClear();
		const build = vi.fn((number: string): FacturaInsert => ({
			organizationId: ORG,
			number,
			kind: "invoice",
			issueDate: "2027-01-16",
			chargeableDate: "2027-01-15",
			snapshot: buildFacturaSnapshot(paidInvoice(), {
				number,
				issueDate: "2027-01-16",
				chargeableDate: "2027-01-15",
				noVatGround: "чл. 113, ал. 9 ЗДДС",
				eurRate: null,
			}),
		}));
		await expect(issueInSeries(build, "stripe")).rejects.toThrow("only Alethia's hosted instance issues фактури");
		await expect(issueInSeries(build, "manual")).rejects.toThrow("only Alethia's hosted instance issues фактури");
		expect(getServiceDb).not.toHaveBeenCalled();
		expect(build).not.toHaveBeenCalled();
	});

	it("issues as before on the hosted instance", async () => {
		const d = deps();
		const out = await requestFactura(paidInvoice({ id: "in_hosted" }), ORG, d);
		expect(out).toMatchObject({ ok: true, factura: { number: "0000000001" } });
		expect(d.store.last).toBe(1);
	});
});

describe("issuedFacturaFor (the receipt email)", () => {
	it("returns the issued фактура with its PDF, and null before one is issued", async () => {
		const d = deps();
		expect(await issuedFacturaFor("in_test_1", d)).toBeNull();
		await requestFactura(paidInvoice(), ORG, d);
		expect(await issuedFacturaFor("in_test_1", d)).toMatchObject({ number: "0000000001" });
		expect(d.store.last).toBe(1);
	});
});

describe("sofiaDay", () => {
	it("dates a payment in Sofia, not UTC", () => {
		expect(sofiaDay(new Date(Date.UTC(2027, 0, 15, 22, 30)))).toBe("2027-01-16");
		expect(sofiaDay(new Date(Date.UTC(2027, 0, 15, 21, 30)))).toBe("2027-01-15");
	});
});

// ── A registered supplier (from 2026-12-01): the Н-18 чл. 52о e-shop document ────────────────────

/** A card payment as Stripe reports it. */
const CARD: PaymentFacts = { transactionReference: "pi_test_1", methodType: "card", cardBrand: "visa", cardLast4: "4242" };

/** VIES's valid answer. */
const VIES_VALID: ViesResult = {
	status: "valid",
	name: "ACME GMBH",
	address: null,
	requestIdentifier: "WAPIAAAAX",
	checkedAt: new Date(Date.UTC(2027, 0, 15, 9, 0, 1)),
};

/** Test dependencies for a registered supplier: a card payment, VIES valid, an e-shop number. */
function registeredDeps(over: Partial<Omit<IssueDeps, "store" | "pdfStorage">> = {}) {
	return deps({
		supplier: REGISTERED_SUPPLIER,
		payments: vi.fn(async () => CARD),
		vies: vi.fn(async () => VIES_VALID),
		priorVies: vi.fn(async (): Promise<FacturaViesPrior | null> => null),
		eshopNumber: () => "RF0001234",
		...over,
	});
}

/** A paid invoice to a consumer (no tax id) in `country`, net 5500, with Stripe's 20% on top. */
function consumerInvoice(country: string, over: Partial<ReturnType<typeof paidInvoice>> = {}) {
	return paidInvoice({
		id: `in_consumer_${country}`,
		customer_name: "Jane Doe",
		customer_address: { line1: "ул. Шипка 1", line2: null, city: "София", postal_code: "1000", state: null, country },
		customer_tax_ids: [],
		total: 6600,
		total_excluding_tax: 5500,
		...over,
	});
}

describe("a registered supplier's Stripe фактура", () => {
	it("a Bulgarian consumer: 20% VAT, the supplier's VAT number, tax group Б, the чл. 52о block", async () => {
		const d = registeredDeps();
		const out = await requestFactura(consumerInvoice("BG"), ORG, d);
		expect(out.ok).toBe(true);
		const row = d.store.rows[0];
		const s = row.snapshot;
		expect(s.vatTreatment).toBe("domestic");
		expect(s.vatRatePercent).toBe(20);
		expect(s.vatMinor).toBe(1100);
		expect(s.taxBaseMinor).toBe(5500);
		expect(s.totalMinor).toBe(6600);
		expect(s.noVatGround).toBeNull();
		expect(s.supplier.identifiers).toContainEqual({ label: "ДДС № / VAT No.", value: "BG208913663" });
		expect(s.lines).toEqual([expect.objectContaining({ taxGroup: "Б", vatRatePercent: 20, vatMinor: 1100, amountMinor: 5500 })]);
		expect(s.eshop).toEqual({
			eshopNumber: "RF0001234",
			orderNumber: "in_consumer_BG",
			transactionReference: "pi_test_1",
			paymentMethod: { type: "card", label: "Банкова карта / Card (VISA •••• 4242), Stripe" },
			// PAID_AT is 09:00 UTC = 11:00 in Sofia (EET, UTC+2).
			paidOn: { date: "2027-01-15", time: "11:00:00" },
			totalEur: "66.00",
			qrPayload: "RF0001234**in_consumer_BG*pi_test_1*2027-01-15*11:00:00*66.00",
		});
		expect(row).toMatchObject({ orderNumber: "in_consumer_BG", transactionReference: "pi_test_1", paymentMethod: "card", viesEvidence: null });
		expect(d.vies).not.toHaveBeenCalled();
	});

	it("an EU consumer (no VAT number): Bulgarian VAT at 20% under the EUR 10,000 threshold", async () => {
		const d = registeredDeps();
		await requestFactura(consumerInvoice("FR"), ORG, d);
		expect(d.store.rows[0].snapshot).toMatchObject({ vatTreatment: "eu_consumer", vatRatePercent: 20, vatMinor: 1100 });
	});

	it("an EU business with a VAT number of its state: reverse charge, the ground printed, VIES evidence kept", async () => {
		const d = registeredDeps();
		await requestFactura(paidInvoice({ id: "in_b2b_de" }), ORG, d);
		const row = d.store.rows[0];
		expect(row.snapshot).toMatchObject({ vatTreatment: "eu_reverse_charge", vatMinor: 0, totalMinor: 5500 });
		expect(row.snapshot.noVatGround).toContain("обратно начисляване");
		expect(row.snapshot.lines[0]).toMatchObject({ taxGroup: "А", vatRatePercent: 0, vatMinor: 0 });
		expect(d.vies).toHaveBeenCalledWith("DE", "DE123456789");
		expect(row.viesEvidence).toEqual({
			country: "DE",
			vatNumber: "DE123456789",
			verdict: "valid",
			checkedAt: "2027-01-15T09:00:01.000Z",
			requestIdentifier: "WAPIAAAAX",
			name: "ACME GMBH",
			reason: null,
		});
	});

	it("refuses a reverse charge VIES calls invalid, and takes no number", async () => {
		const d = registeredDeps({ vies: vi.fn(async (): Promise<ViesResult> => ({ status: "invalid", checkedAt: new Date() })) });
		expect(await requestFactura(paidInvoice({ id: "in_b2b_bad" }), ORG, d)).toMatchObject({ ok: false, reason: "vies_invalid" });
		expect(d.store.last).toBe(0);
	});

	it("VIES unavailable, never confirmed before: HOLDS the document, takes no number (research §11)", async () => {
		const d = registeredDeps({ vies: vi.fn(async (): Promise<ViesResult> => ({ status: "unavailable", reason: "HTTP 503" })) });
		const out = await requestFactura(
			paidInvoice({ id: "in_b2b_down", customer: "cus_de" }),
			ORG,
			d,
		);
		expect(out).toMatchObject({ ok: false, reason: "vies_unavailable" });
		expect(d.priorVies).toHaveBeenCalledWith(ORG, "DE123456789", "cus_de");
		expect(d.store.last).toBe(0);
		expect(d.payments).not.toHaveBeenCalled();
	});

	it("VIES unavailable, the same number confirmed valid before: issues the reverse charge on that evidence", async () => {
		const prior: FacturaViesPrior = { source: "factura", reference: "0000000003", checkedAt: "2027-01-02T10:00:00.000Z", requestIdentifier: "WAPI1" };
		const d = registeredDeps({
			vies: vi.fn(async (): Promise<ViesResult> => ({ status: "unavailable", reason: "MS_UNAVAILABLE" })),
			priorVies: vi.fn(async () => prior),
		});
		expect(await requestFactura(paidInvoice({ id: "in_b2b_down" }), ORG, d)).toMatchObject({ ok: true });
		expect(d.store.rows[0].snapshot).toMatchObject({ vatTreatment: "eu_reverse_charge", vatMinor: 0 });
		expect(d.store.rows[0].viesEvidence).toMatchObject({ verdict: "unavailable", checkedAt: null, reason: "MS_UNAVAILABLE", prior });
	});

	it("asks for an earlier confirmation only when VIES gives no answer", async () => {
		const d = registeredDeps();
		await requestFactura(paidInvoice({ id: "in_b2b_up" }), ORG, d);
		expect(d.priorVies).not.toHaveBeenCalled();
		expect(d.store.rows[0].viesEvidence).not.toHaveProperty("prior");
	});

	it("a business outside the EU: no VAT, the place-of-supply ground", async () => {
		const d = registeredDeps();
		await requestFactura(
			paidInvoice({
				id: "in_b2b_us",
				customer_address: { line1: "1 Main St", line2: null, city: "Austin", postal_code: "78701", state: "TX", country: "US" },
				customer_tax_ids: [{ type: "us_ein", value: "12-3456789" }],
			}),
			ORG,
			d,
		);
		const s = d.store.rows[0].snapshot;
		expect(s).toMatchObject({ vatTreatment: "outside_scope", vatMinor: 0 });
		expect(s.noVatGround).toContain("чл. 21, ал. 2");
		expect(d.vies).not.toHaveBeenCalled();
	});

	it("refuses a consumer outside the EU", async () => {
		const d = registeredDeps();
		const out = await requestFactura(consumerInvoice("US", { total: 5500 }), ORG, d);
		expect(out).toMatchObject({ ok: false, reason: "no_vat_treatment" });
		expect(d.store.last).toBe(0);
	});

	it("refuses when Stripe's tax is not the treatment's: no tax on a Bulgarian sale, or tax on a reverse charge", async () => {
		const d = registeredDeps();
		expect(await requestFactura(consumerInvoice("BG", { total: 5500 }), ORG, d)).toMatchObject({ ok: false, reason: "vat_mismatch" });
		expect(await requestFactura(paidInvoice({ id: "in_rc_taxed", total: 6600 }), ORG, d)).toMatchObject({ ok: false, reason: "vat_mismatch" });
		expect(d.store.last).toBe(0);
	});

	it("tolerates Stripe's per-line rounding and prints the tax Stripe charged, the lines adding up to it", async () => {
		const d = registeredDeps();
		await requestFactura(
			consumerInvoice("BG", {
				id: "in_round",
				// Stripe rounds each line: 200.6 → 201, twice = 402; 20% of the total net rounds to 401.
				total: 1003 + 1003 + 402,
				total_excluding_tax: 1003 + 1003,
				lines: {
					data: [
						{ description: "A", amount: 1003, quantity: 1, period: null },
						{ description: "B", amount: 1003, quantity: 1, period: null },
					],
				},
			}),
			ORG,
			d,
		);
		const s = d.store.rows[0].snapshot;
		expect(s.vatMinor).toBe(402);
		expect(s.lines.reduce((sum, l) => sum + (l.vatMinor ?? 0), 0)).toBe(402);
	});

	it("takes an inclusive price's tax out of the line's net", async () => {
		const d = registeredDeps();
		await requestFactura(
			consumerInvoice("BG", {
				id: "in_inclusive",
				total: 6000,
				total_excluding_tax: 5000,
				lines: { data: [{ description: "Pro", amount: 6000, quantity: 1, period: null, taxes: [{ amount: 1000, tax_behavior: "inclusive" }] }] },
			}),
			ORG,
			d,
		);
		const s = d.store.rows[0].snapshot;
		expect(s.lines).toHaveLength(1);
		expect(s.lines[0]).toMatchObject({ amountMinor: 5000, vatMinor: 1000 });
	});

	it("a USD payment: the EUR equivalent carries the VAT, and the QR total is in EUR", async () => {
		const d = registeredDeps();
		await requestFactura(consumerInvoice("BG", { id: "in_usd", currency: "usd" }), ORG, d);
		const s = d.store.rows[0].snapshot;
		expect(s.eurEquivalent).toMatchObject({ taxBaseEurMinor: 5060, vatEurMinor: 1012 });
		expect(s.eshop?.totalEur).toBe("60.72");
	});

	it("refuses a card payment with no e-shop number, or with no transaction reference, and takes no number", async () => {
		const d = registeredDeps({ eshopNumber: () => null });
		expect(await requestFactura(consumerInvoice("BG"), ORG, d)).toMatchObject({ ok: false, reason: "no_eshop_number" });
		const e = registeredDeps({ payments: vi.fn(async () => null) });
		expect(await requestFactura(consumerInvoice("BG"), ORG, e)).toMatchObject({ ok: false, reason: "no_payment_reference" });
		const f = registeredDeps({ payments: vi.fn(async () => Promise.reject(new Error("stripe down"))) });
		expect(await requestFactura(consumerInvoice("BG"), ORG, f)).toMatchObject({ ok: false, reason: "no_payment_reference" });
		expect(d.store.last + e.store.last + f.store.last).toBe(0);
	});

	it("an invoice nothing was paid on by card carries no чл. 52о block", async () => {
		const d = registeredDeps();
		await requestFactura(consumerInvoice("BG", { id: "in_zero", amount_paid: 0 }), ORG, d);
		expect(d.store.rows[0].snapshot.eshop).toBeNull();
		expect(d.store.rows[0].orderNumber).toBeNull();
		expect(d.payments).not.toHaveBeenCalled();
	});

	it("a consumer's фактура needs a name and a full address (чл. 114, ал. 1, т. 7), not an identification number", async () => {
		const d = registeredDeps();
		expect(
			await requestFactura(consumerInvoice("BG", { id: "in_nocountry", customer_address: null }), ORG, d),
		).toMatchObject({ ok: false, reason: "recipient_incomplete", detail: expect.stringContaining("address") });
		const countryOnly = { line1: null, line2: null, city: null, postal_code: null, state: null, country: "BG" };
		expect(
			await requestFactura(consumerInvoice("BG", { id: "in_countryonly", customer_address: countryOnly }), ORG, d),
		).toMatchObject({ ok: false, reason: "recipient_incomplete", detail: expect.stringContaining("address") });
		expect(d.store.last).toBe(0);
		expect(await requestFactura(consumerInvoice("BG", { id: "in_ok" }), ORG, d)).toMatchObject({ ok: true });
		expect(d.store.rows[0].snapshot.recipient.addressLines).toEqual(["ул. Шипка 1", "1000 София"]);
	});

	it("is idempotent per Stripe invoice: a replay asks neither Stripe nor VIES again and takes no number", async () => {
		const d = registeredDeps();
		const first = await requestFactura(paidInvoice({ id: "in_replay" }), ORG, d);
		const again = await requestFactura(paidInvoice({ id: "in_replay" }), ORG, d);
		expect(again).toEqual(first);
		expect(d.store.last).toBe(1);
		expect(d.payments).toHaveBeenCalledTimes(1);
		expect(d.vies).toHaveBeenCalledTimes(1);
	});
});

describe("the registration date boundary (Sofia time)", () => {
	/** 2026-11-30 23:30 in Sofia (21:30 UTC) and 2026-12-01 00:30 in Sofia (22:30 UTC). */
	const LAST_UNREGISTERED = Date.UTC(2026, 10, 30, 21, 30) / 1000;
	const FIRST_REGISTERED = Date.UTC(2026, 10, 30, 22, 30) / 1000;

	/** A paid invoice at `paidAt` (epoch seconds). */
	function paidOn(id: string, paidAt: number, over: Partial<ReturnType<typeof paidInvoice>> = {}) {
		return paidInvoice({
			id,
			status_transitions: { paid_at: paidAt, finalized_at: null, marked_uncollectible_at: null, voided_at: null },
			...over,
		});
	}

	it("a payment on 30.11 keeps чл. 113, ал. 9 even when issued later", async () => {
		const d = registeredDeps();
		await requestFactura(paidOn("in_nov", LAST_UNREGISTERED), ORG, d);
		const s = d.store.rows[0].snapshot;
		expect(s.chargeableDate).toBe("2026-11-30");
		expect(s.noVatGround).toBe("чл. 113, ал. 9 ЗДДС");
		expect(s.vatTreatment).toBeUndefined();
		expect(s.eshop).toBeUndefined();
		expect(s.supplier.identifiers.map((i) => i.value)).not.toContain("BG208913663");
	});

	it("still refuses tax on a pre-registration payment", async () => {
		const d = registeredDeps();
		expect(await requestFactura(paidOn("in_nov_taxed", LAST_UNREGISTERED, { total: 6600 }), ORG, d)).toMatchObject({
			ok: false,
			reason: "vat_charged",
		});
	});

	it("a payment on 01.12 (00:30 Sofia) is a registered supplier's document", async () => {
		const d = registeredDeps();
		await requestFactura(paidOn("in_dec", FIRST_REGISTERED), ORG, d);
		const s = d.store.rows[0].snapshot;
		expect(s.chargeableDate).toBe("2026-12-01");
		expect(s.vatTreatment).toBe("eu_reverse_charge");
		expect(s.eshop?.paidOn).toEqual({ date: "2026-12-01", time: "00:30:00" });
	});

	it("numbers both from the one series, consecutively", async () => {
		const d = registeredDeps();
		await requestFactura(paidOn("in_a", LAST_UNREGISTERED), ORG, d);
		await requestFactura(paidOn("in_b", FIRST_REGISTERED), ORG, d);
		expect(d.store.rows.map((r) => r.number)).toEqual(["0000000001", "0000000002"]);
	});
});

describe("lookupPriorVies (an earlier confirmation of the same VAT number)", () => {
	/** A query builder whose `limit` answers `rows`. */
	function dbAnswering(rows: unknown[]) {
		const chain = { select: () => chain, from: () => chain, where: () => chain, orderBy: () => chain, limit: async () => rows };
		vi.mocked(getServiceDb).mockReturnValue(chain as never);
	}

	/** A Stripe double listing `ids` as the customer's tax ids. */
	function stripeListing(ids: { id: string; value: string; status: string }[]) {
		return {
			customers: {
				listTaxIds: vi.fn(async () => ({ data: ids.map((t) => ({ id: t.id, value: t.value, verification: { status: t.status } })) })),
			},
		};
	}

	it("finds an earlier фактура whose VIES answer was valid, without asking Stripe", async () => {
		dbAnswering([{ number: "0000000003", evidence: { verdict: "valid", checkedAt: "2027-01-02T10:00:00.000Z", requestIdentifier: "WAPI1" } }]);
		const stripe = stripeListing([]);
		await expect(lookupPriorVies(ORG, "DE123456789", "cus_de", stripe as never)).resolves.toEqual({
			source: "factura",
			reference: "0000000003",
			checkedAt: "2027-01-02T10:00:00.000Z",
			requestIdentifier: "WAPI1",
		});
		expect(stripe.customers.listTaxIds).not.toHaveBeenCalled();
	});

	it("falls back to Stripe's verification of the same tax id, and only a verified one counts", async () => {
		dbAnswering([]);
		const verified = stripeListing([{ id: "txi_1", value: "de 123456789", status: "verified" }]);
		await expect(lookupPriorVies(ORG, "DE123456789", "cus_de", verified as never)).resolves.toMatchObject({ source: "stripe_tax_id", reference: "txi_1" });
		const pending = stripeListing([{ id: "txi_2", value: "DE123456789", status: "pending" }]);
		await expect(lookupPriorVies(ORG, "DE123456789", "cus_de", pending as never)).resolves.toBeNull();
		await expect(lookupPriorVies(ORG, "DE123456789", null, verified as never)).resolves.toBeNull();
	});

	it("is no confirmation when the lookup fails", async () => {
		vi.mocked(getServiceDb).mockImplementation(() => {
			throw new Error("db down");
		});
		await expect(lookupPriorVies(ORG, "DE123456789", "cus_de", stripeListing([]) as never)).resolves.toBeNull();
		vi.mocked(getServiceDb).mockReset();
	});
});
