// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// E2 (design 2026-12-03 §5) through the PRODUCTION dependencies (lib/billing/shadow/deps.ts): a
// candidate that tries every write it could reach — a number, a row, a PDF attach, a stored PDF and a
// Stripe write — reaches none of the real ones. The only object written to storage is the evidence
// record, under shadow/. And the live hook (schedule.ts) returns before the experiment runs, and does
// nothing without a candidate.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerShadowInvoiceDocuments } from "@/lib/billing/invoice-documents";
import { runShadowExperiment } from "@/lib/billing/shadow/experiment";
import { productionShadowDeps } from "@/lib/billing/shadow/deps";
import { scheduleShadowCreditNotes, scheduleShadowExperiment } from "@/lib/billing/shadow/schedule";
import { fakePackage, LIVE, LIVE_PDF, member, PDF_KEY, SOURCE, stripeDouble } from "./fixtures";

const real = vi.hoisted(() => ({
	findIssued: vi.fn(),
	issue: vi.fn(),
	attachPdf: vi.fn(),
	put: vi.fn<(bucket: string, key: string, body: Uint8Array, type: string) => Promise<void>>(),
	get: vi.fn<(bucket: string, key: string) => Promise<Uint8Array | null>>(),
	alert: vi.fn<(alert: unknown) => Promise<boolean>>(),
	stripe: { current: {} },
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/billing/factura/issue", () => ({
	dbFacturaStore: { findIssued: real.findIssued, issue: real.issue, attachPdf: real.attachPdf },
}));
vi.mock("@/lib/storage", () => ({ storage: { put: real.put, get: real.get } }));
vi.mock("@/lib/billing/ecb-rate", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/billing/ecb-rate")>()),
	ecbEurRate: vi.fn(async () => null),
}));
vi.mock("@/lib/billing/operator-alert", () => ({ alertOperator: real.alert }));
vi.mock("@/lib/billing/provider/direct-card", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/billing/provider/direct-card")>()),
	nraEshopNumber: () => null,
}));
vi.mock("@/lib/billing/stripe", () => ({ getStripe: () => real.stripe.current }));
// The credit-note reads (deps.ts) go through the service role; here the database is unreachable.
vi.mock("@/lib/db", () => ({
	getServiceDb: () => {
		throw new Error("db unreachable");
	},
}));

beforeEach(() => {
	vi.clearAllMocks();
	real.findIssued.mockResolvedValue(LIVE);
	real.get.mockImplementation(async (_bucket, key) => (key === PDF_KEY ? Uint8Array.from(LIVE_PDF) : null));
	real.put.mockResolvedValue(undefined);
	real.alert.mockResolvedValue(true);
});

afterEach(() => {
	registerShadowInvoiceDocuments(null);
});

/** The shadow slot as lib/hosted.ts fills it. */
function slot(port = fakePackage()) {
	return { port, candidate: { coreVersion: 2, upstreamCommit: null } };
}

describe("E2 through the production dependencies", () => {
	it("a candidate's number, row, attach, PDF and Stripe write reach nothing real; only the evidence is stored", async () => {
		const stripe = stripeDouble();
		real.stripe.current = stripe;
		const port = fakePackage({
			extra: async (core) => {
				member(member(core.stripe(), "invoices"), "create");
			},
		});
		const e = await runShadowExperiment(SOURCE, "live", productionShadowDeps(slot(port)));

		expect(e.outcome).toBe("error");
		expect(e.refused).toEqual(["stripe.invoices.create"]);
		expect(real.issue).not.toHaveBeenCalled();
		expect(real.attachPdf).not.toHaveBeenCalled();
		expect(stripe.invoices.create).not.toHaveBeenCalled();
		expect(real.put).toHaveBeenCalledOnce();
		const [bucket, key, , type] = real.put.mock.calls[0] ?? [];
		expect(bucket).toBe("invoices");
		expect(key).toMatch(/^shadow\/2\d{3}-\d\d-\d\d\/0000000001-live-/);
		expect(type).toBe("application/json");
		expect(real.alert).toHaveBeenCalledOnce();
	});

	it("a clean candidate matches through the same dependencies", async () => {
		real.stripe.current = stripeDouble();
		const e = await runShadowExperiment(SOURCE, "live", productionShadowDeps(slot()));
		expect(e.outcome).toBe("match");
		// The stored original was only read; the one write is the evidence record.
		expect(real.get).toHaveBeenCalledWith("invoices", PDF_KEY);
		expect(real.put).toHaveBeenCalledOnce();
		expect(real.issue).not.toHaveBeenCalled();
		expect(real.attachPdf).not.toHaveBeenCalled();
		expect(real.alert).not.toHaveBeenCalled();
	});
});

describe("the live hook", () => {
	it("does nothing without a shadow candidate", async () => {
		scheduleShadowExperiment(SOURCE);
		await globalThis.__alethiaShadowChain;
		expect(real.findIssued).not.toHaveBeenCalled();
		expect(real.put).not.toHaveBeenCalled();
	});

	it("returns before the experiment runs, never throws, and runs it after", async () => {
		real.stripe.current = stripeDouble();
		registerShadowInvoiceDocuments(slot());
		expect(scheduleShadowExperiment(SOURCE)).toBeUndefined();
		expect(real.findIssued).not.toHaveBeenCalled();
		await vi.waitFor(() => expect(real.put).toHaveBeenCalledOnce());
		expect(real.findIssued).toHaveBeenCalledWith("in_test_1");
	});

	it("keeps running later experiments after one fails outright", async () => {
		real.stripe.current = stripeDouble();
		registerShadowInvoiceDocuments(slot());
		real.findIssued.mockRejectedValueOnce(new Error("db down"));
		scheduleShadowExperiment(SOURCE);
		scheduleShadowExperiment(SOURCE);
		await vi.waitFor(() => expect(real.put).toHaveBeenCalledTimes(2));
		expect(real.alert).toHaveBeenCalledOnce();
	});

	it("credit notes: does nothing without a shadow candidate", async () => {
		scheduleShadowCreditNotes({ providerChargeId: "ch_1", providerRefundId: "re_1", raw: { id: "re_1", object: "refund" } });
		await globalThis.__alethiaShadowChain;
		expect(real.put).not.toHaveBeenCalled();
	});

	it("credit notes: returns before the experiment runs, and a failed live read is recorded and paged, never thrown", async () => {
		real.stripe.current = stripeDouble();
		registerShadowInvoiceDocuments(slot());
		const src = { providerChargeId: "ch_1", providerRefundId: "re_1", raw: { id: "re_1", object: "refund" } };
		expect(scheduleShadowCreditNotes(src)).toBeUndefined();
		expect(real.put).not.toHaveBeenCalled();
		await vi.waitFor(() => expect(real.put).toHaveBeenCalledOnce());
		const [, key] = real.put.mock.calls[0] ?? [];
		expect(key).toMatch(/^shadow\/2\d{3}-\d\d-\d\d\/re_1-live-/);
		expect(real.alert).toHaveBeenCalledOnce();
	});
});
