// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The audit-stream bootstrap (lib/rpc/procedures/audit-stream.ts) as the Streaming section reads it
// (#8655): besides the entitlement, the manage decision and the delivery settings, the S3 trust
// values for THE ADDRESSED organization (Q2) — the issuer only when this instance has one, the
// audience AWS STS checks, and the subject the worker signs with — and which kind of instance answers.
// That the subject follows the address, never the session, is tests/integration/rpc-tenancy's claim.

import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "0b7f2c9e-5d1a-4c3e-9f20-7a1b6d4e8c35";

const h = vi.hoisted(() => ({
	issuer: true,
	edition: "enterprise" as "enterprise" | "community",
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/rpc/base", () => ({ query: { handler: (fn: unknown) => fn } }));
vi.mock("@/lib/authz/guard", () => ({
	authorizeQuiet: vi.fn(async () => ({ credential: "session", userId: "u-1", orgId: ORG })),
	authorizeRead: vi.fn(),
}));
vi.mock("@/lib/authz", () => ({ getPdp: () => ({ can: async () => ({ allowed: true }) }) }));
vi.mock("@/lib/authz/entitlements", () => ({ getEntitlements: () => ({ auditStream: true }) }));
vi.mock("@/lib/audit-stream/destinations", () => ({ listAuditStreamDestinations: vi.fn() }));
vi.mock("@/lib/enterprise", () => ({ editionState: () => ({ kind: h.edition }) }));
vi.mock("@/lib/oidc/issuer", () => ({
	oidcIssuerConfigured: () => h.issuer,
	issuerUrl: () => "https://alethialabs.io/api/oidc",
}));

import { readAuditStreamBootstrap } from "@/lib/rpc/procedures/audit-stream";
import { auditStreamSubject } from "@/lib/validations/audit-stream";

beforeEach(() => {
	h.issuer = true;
	h.edition = "enterprise";
	vi.unstubAllEnvs();
});

describe("bootstrap.s3Trust", () => {
	it("carries the issuer, STS's audience and the addressed organization's subject", async () => {
		const b = await readAuditStreamBootstrap();
		expect(b.s3Trust).toEqual({
			issuer: "https://alethialabs.io/api/oidc",
			audience: "sts.amazonaws.com",
			subject: `alethia:audit-stream:org:${ORG}`,
		});
	});

	it("names no issuer on an instance that has none, and keeps the subject", async () => {
		h.issuer = false;
		const b = await readAuditStreamBootstrap();
		expect(b.s3Trust.issuer).toBeNull();
		expect(b.s3Trust.subject).toBe(`alethia:audit-stream:org:${ORG}`);
	});

	it("uses the subject format the enterprise worker signs with (ee/src/audit-stream/aws.ts)", () => {
		expect(auditStreamSubject("x")).toBe("alethia:audit-stream:org:x");
	});
});

describe("bootstrap.instance", () => {
	it("is hosted on the hosted service", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		expect((await readAuditStreamBootstrap()).instance).toBe("hosted");
	});

	it("is self-managed with the enterprise build, and community without it", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "self-managed");
		expect((await readAuditStreamBootstrap()).instance).toBe("self-managed");
		h.edition = "community";
		expect((await readAuditStreamBootstrap()).instance).toBe("community");
	});
});
