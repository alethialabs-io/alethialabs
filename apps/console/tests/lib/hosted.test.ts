// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8063: lib/hosted.ts loads the private hosted package only in hosted mode, registers its invoice
// document port, and refuses to start when it cannot — but a MISSING package is fatal only with the
// opt-in `ALETHIA_REQUIRE_HOSTED_MODULE=1`, because production runs the public image in hosted mode
// today and must keep doing exactly what it does. These tests drive the loader through a stubbed
// `createRequire`, so each case decides whether the package is there and what it exports.

import { HOSTED_CORE_VERSION, type InvoiceDocumentPort, SUPPORTED_HOSTED_CORE_VERSIONS } from "@alethia/billing-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

/** What each `createRequire(base)` call hands back: the chunk-relative and the cwd-relative base. */
const requireFor = vi.hoisted(() => ({
	chunk: vi.fn<(id: string) => unknown>(),
	cwd: vi.fn<(id: string) => unknown>(),
}));

const core = vi.hoisted(() => ({
	store: { findIssued: vi.fn(), issue: vi.fn(), attachPdf: vi.fn() },
	creditNotes: { findCreditNote: vi.fn(), creditedMinor: vi.fn() },
	sweep: {
		pendingInvoices: vi.fn(),
		markIssued: vi.fn(),
		claimAlert: vi.fn(),
		documentsWithoutPdf: vi.fn(),
		viesRecheckCandidates: vi.fn(),
		recordViesRecheck: vi.fn(),
	},
	priorVies: vi.fn<(orgId: string, vat: string, customer: string | null) => Promise<unknown>>(),
	vies: vi.fn<(country: string, vat: string) => Promise<unknown>>(),
	eshop: vi.fn<() => string | null>(),
	put: vi.fn<(bucket: string, key: string, body: Uint8Array, type: string) => Promise<void>>(),
	get: vi.fn<(bucket: string, key: string) => Promise<Uint8Array | null>>(),
	ecb: vi.fn<(currency: string, on: Date) => Promise<{ eurPerUnit: string; source: string } | null>>(),
	alert: vi.fn<(alert: unknown) => Promise<boolean>>(),
	stripe: { tag: "stripe-client" },
}));

vi.mock("@/lib/enterprise-require", () => ({
	requireFromWorkingDirectory: (specifier: string) => {
		try {
			return requireFor.cwd(specifier);
		} catch {
			return undefined;
		}
	},
}));

vi.mock("node:module", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:module")>();
	const createRequire = () => requireFor.chunk;
	return { ...actual, default: { ...actual, createRequire }, createRequire };
});

vi.mock("@/lib/billing/factura/issue", () => ({ dbFacturaStore: core.store, lookupPriorVies: core.priorVies }));
vi.mock("@/lib/billing/factura/credit-note", () => ({
	dbCreditNoteStore: {
		findIssued: core.store.findIssued,
		issue: core.store.issue,
		attachPdf: core.store.attachPdf,
		...core.creditNotes,
	},
}));
vi.mock("@/lib/billing/factura/sweeper", () => ({ dbSweepStore: core.sweep }));
vi.mock("@/lib/billing/vies", () => ({ checkVatNumber: core.vies }));
vi.mock("@/lib/billing/provider/direct-card", () => ({ nraEshopNumber: core.eshop }));
vi.mock("@/lib/storage", () => ({ storage: { put: core.put, get: core.get } }));
vi.mock("@/lib/billing/ecb-rate", () => ({ ecbEurRate: core.ecb }));
vi.mock("@/lib/billing/operator-alert", () => ({ alertOperator: core.alert }));
vi.mock("@/lib/billing/stripe", () => ({ getStripe: () => core.stripe }));

/**
 * The package name as Node prints it in a missing-module error. Assembled rather than written out:
 * this file fabricates that error and never imports the package, and the boundary guards refuse the
 * quoted literal outside lib/hosted.ts.
 */
const HOSTED_PACKAGE = ["@alethia", "hosted"].join("/");

/** Node's missing-module error for the hosted package. */
function missing(): Error {
	return Object.assign(new Error(`Cannot find module '${HOSTED_PACKAGE}'`), { code: "MODULE_NOT_FOUND" });
}

/** Makes the package absent from both resolution bases. */
function packageAbsent(): void {
	requireFor.chunk.mockImplementation(() => {
		throw missing();
	});
	requireFor.cwd.mockImplementation(() => {
		throw missing();
	});
}

/** A well-formed invoice document port. */
function port(): InvoiceDocumentPort {
	return {
		issueForPaidInvoice: vi.fn(),
		issueForRefund: vi.fn(),
		issuedFor: vi.fn(),
		sweep: vi.fn(),
	};
}

/** Fresh copies of the loader and the port registry, so each case starts undecided. */
async function fresh() {
	vi.resetModules();
	const hosted = await import("@/lib/hosted");
	const documents = await import("@/lib/billing/invoice-documents");
	return { ...hosted, ...documents };
}

beforeEach(() => {
	requireFor.chunk.mockReset();
	requireFor.cwd.mockReset();
	vi.unstubAllEnvs();
	vi.stubEnv("ALETHIA_REQUIRE_HOSTED_MODULE", "");
	vi.stubEnv("ALETHIA_HOSTED_SHADOW", "");
	core.put.mockResolvedValue(undefined);
	core.get.mockResolvedValue(null);
	core.alert.mockResolvedValue(true);
});

afterEach(() => {
	globalThis.__alethiaInvoiceDocuments = undefined;
	globalThis.__alethiaShadowInvoiceDocuments = undefined;
});

describe("a self-managed (community) process", () => {
	it("never tries to load the package", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "");
		const { loadHostedModule, getInvoiceDocuments, communityInvoiceDocuments } = await fresh();
		await expect(loadHostedModule()).resolves.toEqual({ kind: "not-hosted" });
		expect(requireFor.chunk).not.toHaveBeenCalled();
		expect(getInvoiceDocuments()).toBe(communityInvoiceDocuments);
	});

	it("refuses to start when the opt-in is set: it would be built to issue and configured never to", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "self-managed");
		vi.stubEnv("ALETHIA_REQUIRE_HOSTED_MODULE", "1");
		const { loadHostedModule } = await fresh();
		await expect(loadHostedModule()).rejects.toThrow(/ALETHIA_DEPLOYMENT_MODE is not "hosted"/);
	});
});

describe("a hosted process without the opt-in (today's production)", () => {
	it("starts with the package absent and registers nothing, so the in-tree code is untouched", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		packageAbsent();
		const { loadHostedModule, hostedState, getInvoiceDocuments, communityInvoiceDocuments } = await fresh();
		await expect(loadHostedModule()).resolves.toEqual({ kind: "absent" });
		expect(hostedState()).toEqual({ kind: "absent" });
		expect(getInvoiceDocuments()).toBe(communityInvoiceDocuments);
	});

	it("treats an explicit 0 as no opt-in", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		vi.stubEnv("ALETHIA_REQUIRE_HOSTED_MODULE", "0");
		packageAbsent();
		const { loadHostedModule } = await fresh();
		await expect(loadHostedModule()).resolves.toEqual({ kind: "absent" });
	});
});

describe("a hosted process with the package present and valid", () => {
	it("registers its invoice document port, built against this core's HostedCore", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		const hostedPort = port();
		const register = vi.fn<(core: unknown) => { invoiceDocuments: InvoiceDocumentPort }>(() => ({
			invoiceDocuments: hostedPort,
		}));
		requireFor.chunk.mockReturnValue({ register });
		const { loadHostedModule, getInvoiceDocuments } = await fresh();
		await expect(loadHostedModule()).resolves.toEqual({ kind: "loaded", invoiceDocuments: true });
		expect(getInvoiceDocuments()).toBe(hostedPort);
		expect(register).toHaveBeenCalledOnce();
		expect(register.mock.calls[0]?.[0]).toMatchObject({
			version: HOSTED_CORE_VERSION,
			supportedVersions: SUPPORTED_HOSTED_CORE_VERSIONS,
			documents: core.store,
		});
	});

	it("offers a package built for HostedCore version 1 version 1, so it registers before it is re-pinned", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		const register = vi.fn<(core: unknown) => { invoiceDocuments: InvoiceDocumentPort }>(() => ({
			invoiceDocuments: port(),
		}));
		requireFor.chunk.mockReturnValue({ register, BUILT_FOR_CORE_VERSION: 1 });
		const { loadHostedModule } = await fresh();
		await expect(loadHostedModule()).resolves.toEqual({ kind: "loaded", invoiceDocuments: true });
		expect(register.mock.calls[0]?.[0]).toMatchObject({ version: 1, supportedVersions: [1, 2] });
	});

	it("offers a package built for version 2 version 2", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		const register = vi.fn<(core: unknown) => { invoiceDocuments: InvoiceDocumentPort }>(() => ({
			invoiceDocuments: port(),
		}));
		requireFor.chunk.mockReturnValue({ register, BUILT_FOR_CORE_VERSION: 2 });
		const { loadHostedModule } = await fresh();
		await loadHostedModule();
		expect(register.mock.calls[0]?.[0]).toMatchObject({ version: 2 });
	});

	it("loads once per module instance", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		const register = vi.fn(() => ({ invoiceDocuments: port() }));
		requireFor.chunk.mockReturnValue({ register });
		const { loadHostedModule } = await fresh();
		await Promise.all([loadHostedModule(), loadHostedModule()]);
		await loadHostedModule();
		expect(register).toHaveBeenCalledOnce();
	});

	it("finds a package only the working directory can see", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		vi.stubEnv("ALETHIA_REQUIRE_HOSTED_MODULE", "1");
		const hostedPort = port();
		requireFor.chunk.mockImplementation(() => {
			throw missing();
		});
		requireFor.cwd.mockReturnValue({ register: () => ({ invoiceDocuments: hostedPort }) });
		const { loadHostedModule, getInvoiceDocuments } = await fresh();
		await expect(loadHostedModule()).resolves.toEqual({ kind: "loaded", invoiceDocuments: true });
		expect(getInvoiceDocuments()).toBe(hostedPort);
	});

	it("without the opt-in, accepts a package that provides no invoice port and registers nothing", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		requireFor.chunk.mockReturnValue({ register: () => ({}) });
		const { loadHostedModule, getInvoiceDocuments, communityInvoiceDocuments } = await fresh();
		await expect(loadHostedModule()).resolves.toEqual({ kind: "loaded", invoiceDocuments: false });
		expect(getInvoiceDocuments()).toBe(communityInvoiceDocuments);
	});

	it("hands it core adapters that reach the invoice bucket, the ECB rate, the operator and Stripe", async () => {
		const { buildHostedCore } = await fresh();
		const hostedCore = await buildHostedCore();

		const pdf = new Uint8Array([1, 2]);
		await hostedCore.storage.put("org/in_1.pdf", pdf);
		expect(core.put).toHaveBeenCalledWith("invoices", "org/in_1.pdf", pdf, "application/pdf");
		await hostedCore.storage.get("org/in_1.pdf");
		expect(core.get).toHaveBeenCalledWith("invoices", "org/in_1.pdf");

		core.ecb.mockResolvedValueOnce({ eurPerUnit: "0.92000000", source: "ECB:2026-11-27" });
		await expect(hostedCore.eurRate("usd", "2026-11-28")).resolves.toEqual({
			rate: "0.92000000",
			source: "ECB:2026-11-27",
		});
		expect(core.ecb).toHaveBeenCalledWith("usd", new Date("2026-11-28T12:00:00Z"));
		core.ecb.mockResolvedValueOnce(null);
		await expect(hostedCore.eurRate("gbp", "2026-11-28")).resolves.toBeNull();

		await hostedCore.alertOperator({ title: "t", body: "b", dedupeKey: "in_1" });
		expect(core.alert).toHaveBeenCalledWith({
			title: "t",
			summary: "b",
			subject: { type: "stripe_customer", id: "in_1" },
		});

		expect(hostedCore.stripe()).toBe(core.stripe);
		expect(() => hostedCore.log.info("hello", { a: 1 })).not.toThrow();
		expect(() => hostedCore.log.error("oops")).not.toThrow();
	});

	it("hands it, as HostedCore version 2, the three stores in one object, the clock, VIES, the prior VIES answer and the e-shop number", async () => {
		const { buildHostedCore } = await fresh();
		const hostedCore = await buildHostedCore();
		expect(hostedCore.version).toBe(2);

		// The union store: every method of the фактура, credit-note and sweep stores, each the store's own.
		expect(hostedCore.documents.findIssued).toBe(core.store.findIssued);
		expect(hostedCore.documents.issue).toBe(core.store.issue);
		expect(hostedCore.documents.attachPdf).toBe(core.store.attachPdf);
		expect(hostedCore.documents.findCreditNote).toBe(core.creditNotes.findCreditNote);
		expect(hostedCore.documents.creditedMinor).toBe(core.creditNotes.creditedMinor);
		for (const name of Object.keys(core.sweep)) {
			expect(Reflect.get(hostedCore.documents, name)).toBe(Reflect.get(core.sweep, name));
		}

		const before = Date.now();
		expect(hostedCore.now().getTime()).toBeGreaterThanOrEqual(before);

		const valid = { status: "valid", name: null, address: null, requestIdentifier: "WAPI1", checkedAt: new Date() };
		core.vies.mockResolvedValueOnce(valid);
		await expect(hostedCore.vies("DE", "DE123456789")).resolves.toBe(valid);
		expect(core.vies).toHaveBeenCalledWith("DE", "DE123456789");

		const prior = { source: "factura", reference: "0000000007", checkedAt: null, requestIdentifier: null };
		core.priorVies.mockResolvedValueOnce(prior);
		await expect(hostedCore.priorVies("org_1", "DE123456789", "cus_1")).resolves.toBe(prior);
		expect(core.priorVies).toHaveBeenCalledWith("org_1", "DE123456789", "cus_1");

		core.eshop.mockReturnValueOnce("RF0000001");
		expect(hostedCore.directCard.nraEshopNumber()).toBe("RF0000001");
	});

	it("is told the version it was negotiated, and still lists every supported one", async () => {
		const { buildHostedCore } = await fresh();
		const v1 = await buildHostedCore(1);
		expect(v1.version).toBe(1);
		expect(v1.supportedVersions).toEqual([1, 2]);
	});
});

describe("a hosted process with the package present but unusable refuses to start, opt-in or not", () => {
	it("refuses a package built for a HostedCore version this console cannot serve, before registering it", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		const register = vi.fn(() => ({ invoiceDocuments: port() }));
		requireFor.chunk.mockReturnValue({ register, BUILT_FOR_CORE_VERSION: 3 });
		const { loadHostedModule } = await fresh();
		await expect(loadHostedModule()).rejects.toThrow(/built for HostedCore version 3/);
		expect(register).not.toHaveBeenCalled();
	});

	it("refuses a package with no register(core), and keeps refusing on every call", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		requireFor.chunk.mockReturnValue({ notRegister: true });
		const { loadHostedModule, hostedState } = await fresh();
		await expect(loadHostedModule()).rejects.toThrow(/does not export register\(core\)/);
		await expect(loadHostedModule()).rejects.toThrow(/does not export register\(core\)/);
		expect(hostedState()?.kind).toBe("failed");
	});

	it("refuses when register(core) throws (how a package built for another HostedCore version refuses)", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		requireFor.chunk.mockReturnValue({
			register: () => {
				throw new Error("HostedCore version 2 expected");
			},
		});
		const { loadHostedModule } = await fresh();
		await expect(loadHostedModule()).rejects.toThrow("HostedCore version 2 expected");
	});

	it("refuses an invoice port missing an operation", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		const full = port();
		const partial = {
			issueForPaidInvoice: full.issueForPaidInvoice,
			issueForRefund: full.issueForRefund,
			issuedFor: full.issuedFor,
		};
		requireFor.chunk.mockReturnValue({ register: () => ({ invoiceDocuments: partial }) });
		const { loadHostedModule, getInvoiceDocuments, communityInvoiceDocuments } = await fresh();
		await expect(loadHostedModule()).rejects.toThrow(/without all four operations/);
		expect(getInvoiceDocuments()).toBe(communityInvoiceDocuments);
	});

	it("refuses when register(core) returns no module", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		requireFor.chunk.mockReturnValue({ register: () => null });
		const { loadHostedModule } = await fresh();
		await expect(loadHostedModule()).rejects.toThrow(/returned no module/);
	});

	it("refuses a package that throws while it evaluates", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		requireFor.chunk.mockImplementation(() => {
			throw new Error("SyntaxError in the bundle");
		});
		const { loadHostedModule } = await fresh();
		await expect(loadHostedModule()).rejects.toThrow("SyntaxError in the bundle");
	});
});

describe("a hosted process with the opt-in", () => {
	it("refuses to start when the package is missing, and keeps refusing", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		vi.stubEnv("ALETHIA_REQUIRE_HOSTED_MODULE", "1");
		packageAbsent();
		const { loadHostedModule } = await fresh();
		await expect(loadHostedModule()).rejects.toThrow(/is not installed/);
		await expect(loadHostedModule()).rejects.toThrow(/is not installed/);
	});

	it("refuses to start when the package provides no invoice port", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		vi.stubEnv("ALETHIA_REQUIRE_HOSTED_MODULE", "1");
		requireFor.chunk.mockReturnValue({ register: () => ({}) });
		const { loadHostedModule } = await fresh();
		await expect(loadHostedModule()).rejects.toThrow(/provides no invoiceDocuments port/);
	});

	it("refuses an unrecognised opt-in value rather than reading it as 'not required'", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		vi.stubEnv("ALETHIA_REQUIRE_HOSTED_MODULE", "true");
		packageAbsent();
		const { loadHostedModule } = await fresh();
		await expect(loadHostedModule()).rejects.toThrow(/unrecognised value/);
	});
});

describe("shadow mode (ALETHIA_HOSTED_SHADOW=1, design 2026-12-03 §3.4)", () => {
	it("registers the package as the shadow candidate, never in effect, against a core that refuses outside an experiment", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		vi.stubEnv("ALETHIA_HOSTED_SHADOW", "1");
		const hostedPort = port();
		const register = vi.fn<(core: unknown) => { invoiceDocuments: InvoiceDocumentPort }>(() => ({
			invoiceDocuments: hostedPort,
		}));
		requireFor.chunk.mockReturnValue({ register, BUILT_FOR_CORE_VERSION: 2, UPSTREAM_COMMIT: "abc123" });
		const {
			loadHostedModule,
			getInvoiceDocuments,
			communityInvoiceDocuments,
			invoiceDocumentsSource,
			getShadowInvoiceDocuments,
			shadowInvoiceDocumentsSource,
		} = await fresh();
		await expect(loadHostedModule()).resolves.toEqual({ kind: "loaded", invoiceDocuments: true, shadow: true });
		expect(getInvoiceDocuments()).toBe(communityInvoiceDocuments);
		expect(invoiceDocumentsSource()).toBe("community");
		expect(shadowInvoiceDocumentsSource()).toBe("hosted-package");
		expect(getShadowInvoiceDocuments()).toEqual({
			port: hostedPort,
			candidate: { coreVersion: 2, upstreamCommit: "abc123" },
		});
		const given: unknown = register.mock.calls[0]?.[0];
		expect(given).toMatchObject({ version: 2, supportedVersions: [1, 2] });
		// The shadow core is not the production one: it reaches nothing real outside an experiment.
		const now: unknown = typeof given === "object" && given !== null ? Reflect.get(given, "now") : undefined;
		if (typeof now !== "function") throw new Error("no now()");
		expect(() => Reflect.apply(now, given, [])).toThrow(/outside a shadow experiment/);
	});

	it("refuses a package built for HostedCore version 1, whose clock and VIES the experiment cannot hand in", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		vi.stubEnv("ALETHIA_HOSTED_SHADOW", "1");
		const register = vi.fn(() => ({ invoiceDocuments: port() }));
		requireFor.chunk.mockReturnValue({ register, BUILT_FOR_CORE_VERSION: 1 });
		const { loadHostedModule } = await fresh();
		await expect(loadHostedModule()).rejects.toThrow(/must be built for version 2 or later/);
		expect(register).not.toHaveBeenCalled();
	});

	it("still makes a missing package fatal under the opt-in", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		vi.stubEnv("ALETHIA_HOSTED_SHADOW", "1");
		vi.stubEnv("ALETHIA_REQUIRE_HOSTED_MODULE", "1");
		packageAbsent();
		const { loadHostedModule } = await fresh();
		await expect(loadHostedModule()).rejects.toThrow(/is not installed/);
	});

	it("refuses an unrecognised value", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		vi.stubEnv("ALETHIA_HOSTED_SHADOW", "yes");
		packageAbsent();
		const { loadHostedModule } = await fresh();
		await expect(loadHostedModule()).rejects.toThrow(/ALETHIA_HOSTED_SHADOW must be "1" or "0"/);
	});

	it("refuses on a process that is not hosted", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "self-managed");
		vi.stubEnv("ALETHIA_HOSTED_SHADOW", "1");
		const { loadHostedModule } = await fresh();
		await expect(loadHostedModule()).rejects.toThrow(/ALETHIA_HOSTED_SHADOW=1 is set but ALETHIA_DEPLOYMENT_MODE is not "hosted"/);
	});
});
