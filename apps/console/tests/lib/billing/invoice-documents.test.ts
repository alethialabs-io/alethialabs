// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #8061: the console's handle on the invoice document port. With nothing registered every caller
// gets the community default, which issues nothing, pages nothing and never throws; a registered
// hosted implementation replaces it, and unregistering brings the default back.

import {
	HOSTED_CORE_VERSION,
	type InvoiceDocumentPort,
	isCompatibleHostedCore,
	NOT_ISSUED_HERE,
	negotiateHostedCoreVersion,
	type PaidInvoiceSource,
	SUPPORTED_HOSTED_CORE_VERSIONS,
} from "@alethia/billing-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	communityInvoiceDocuments,
	getInvoiceDocuments,
	getShadowInvoiceDocuments,
	invoiceDocumentsSource,
	registerBuiltInInvoiceDocuments,
	registerInvoiceDocuments,
	registerShadowInvoiceDocuments,
	shadowInvoiceDocumentsSource,
} from "@/lib/billing/invoice-documents";

const PAID: PaidInvoiceSource = {
	provider: "stripe",
	providerInvoiceId: "in_123",
	organizationId: "org_1",
	paidAt: new Date("2026-11-29T10:00:00Z"),
	currency: "eur",
	totalMinor: 4900,
	raw: {},
};

afterEach(() => registerInvoiceDocuments(null));

describe("getInvoiceDocuments", () => {
	it("returns the community default when nothing is registered", () => {
		expect(getInvoiceDocuments()).toBe(communityInvoiceDocuments);
	});

	it("returns the registered port, and the default again once it is unregistered", () => {
		const hosted: InvoiceDocumentPort = {
			issueForPaidInvoice: vi.fn(),
			issueForRefund: vi.fn(),
			issuedFor: vi.fn(),
			sweep: vi.fn(),
		};
		registerInvoiceDocuments(hosted);
		expect(getInvoiceDocuments()).toBe(hosted);
		registerInvoiceDocuments(null);
		expect(getInvoiceDocuments()).toBe(communityInvoiceDocuments);
	});
});

describe("precedence between the hosted package and the built-in port (#7972)", () => {
	afterEach(() => registerBuiltInInvoiceDocuments(null));

	/** A port whose operations are distinct mocks, so identity checks name which one answered. */
	function port(): InvoiceDocumentPort {
		return { issueForPaidInvoice: vi.fn(), issueForRefund: vi.fn(), issuedFor: vi.fn(), sweep: vi.fn() };
	}

	it("the hosted package answers when the built-in port registers AFTER it (the boot order that broke)", () => {
		const pkg = port();
		const builtIn = port();
		registerInvoiceDocuments(pkg);
		registerBuiltInInvoiceDocuments(builtIn);
		expect(getInvoiceDocuments()).toBe(pkg);
		expect(invoiceDocumentsSource()).toBe("hosted-package");
	});

	it("the hosted package answers when the built-in port registers before it", () => {
		const pkg = port();
		registerBuiltInInvoiceDocuments(port());
		registerInvoiceDocuments(pkg);
		expect(getInvoiceDocuments()).toBe(pkg);
	});

	it("the built-in port answers when no package is installed, and the default when neither is", () => {
		const builtIn = port();
		registerBuiltInInvoiceDocuments(builtIn);
		expect(getInvoiceDocuments()).toBe(builtIn);
		expect(invoiceDocumentsSource()).toBe("built-in");
		registerBuiltInInvoiceDocuments(null);
		expect(getInvoiceDocuments()).toBe(communityInvoiceDocuments);
		expect(invoiceDocumentsSource()).toBe("community");
	});
});

describe("the community default", () => {
	it("issues no document for a paid invoice, with no deadline to page about", async () => {
		const outcome = await getInvoiceDocuments().issueForPaidInvoice(PAID);
		expect(outcome).toMatchObject({ ok: false, reason: NOT_ISSUED_HERE, dueBy: null });
	});

	it("issues no credit note and has no issued document", async () => {
		const port = getInvoiceDocuments();
		await expect(port.issueForRefund({ providerChargeId: "ch_1", raw: {} })).resolves.toBeUndefined();
		await expect(port.issuedFor("in_123")).resolves.toBeNull();
	});

	it("sweeps nothing", async () => {
		await expect(getInvoiceDocuments().sweep(new Date())).resolves.toEqual({ retried: 0, paged: 0 });
	});
});

describe("isCompatibleHostedCore", () => {
	it("accepts the core version the package was built against", () => {
		expect(isCompatibleHostedCore({ version: HOSTED_CORE_VERSION })).toBe(true);
		expect(isCompatibleHostedCore({ version: HOSTED_CORE_VERSION + 1 })).toBe(false);
	});

	it("accepts a core that offers another version but lists this one as supported", () => {
		expect(isCompatibleHostedCore({ version: 1, supportedVersions: [1, HOSTED_CORE_VERSION] })).toBe(true);
		expect(isCompatibleHostedCore({ version: 1, supportedVersions: [1] })).toBe(false);
	});
});

describe("negotiateHostedCoreVersion (#7972: core serves v1 and v2 packages for one release)", () => {
	it("is version 2, and still serves version 1", () => {
		expect(HOSTED_CORE_VERSION).toBe(2);
		expect(SUPPORTED_HOSTED_CORE_VERSIONS).toEqual([1, 2]);
	});

	it("offers a package the version it was built for, when supported", () => {
		expect(negotiateHostedCoreVersion(1)).toBe(1);
		expect(negotiateHostedCoreVersion(2)).toBe(2);
	});

	it("offers the current version to a package that declares none", () => {
		expect(negotiateHostedCoreVersion(undefined)).toBe(HOSTED_CORE_VERSION);
	});

	it("serves no version it does not support, and nothing that is not a number", () => {
		expect(negotiateHostedCoreVersion(3)).toBeNull();
		expect(negotiateHostedCoreVersion(0)).toBeNull();
		expect(negotiateHostedCoreVersion("2")).toBeNull();
		expect(negotiateHostedCoreVersion(null)).toBeNull();
	});
});

describe("the shadow slot (design 2026-12-03 §3.4)", () => {
	afterEach(() => {
		registerShadowInvoiceDocuments(null);
		registerBuiltInInvoiceDocuments(null);
	});

	/** A port whose operations are distinct mocks. */
	function port(): InvoiceDocumentPort {
		return { issueForPaidInvoice: vi.fn(), issueForRefund: vi.fn(), issuedFor: vi.fn(), sweep: vi.fn() };
	}

	it("never answers a caller: the built-in port stays in effect beside a shadow candidate", () => {
		const builtIn = port();
		const candidate = port();
		registerBuiltInInvoiceDocuments(builtIn);
		expect(shadowInvoiceDocumentsSource()).toBe("none");
		expect(getShadowInvoiceDocuments()).toBeNull();
		registerShadowInvoiceDocuments({ port: candidate, candidate: { coreVersion: 2, upstreamCommit: null } });
		expect(getInvoiceDocuments()).toBe(builtIn);
		expect(invoiceDocumentsSource()).toBe("built-in");
		expect(shadowInvoiceDocumentsSource()).toBe("hosted-package");
		expect(getShadowInvoiceDocuments()?.port).toBe(candidate);
	});
});
