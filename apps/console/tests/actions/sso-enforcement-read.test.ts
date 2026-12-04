// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The read the enforced single sign-on settings show (lib/rpc/procedures/sso-enforcement.ts): what is
// enforced, whether the caller may change it, and the verified domains. The database is a stand-in
// keyed by table; the SQL runs against Postgres in tests/integration/enforced-sso-settings.test.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "a1e5c7d9-2b4f-4e6a-8c0d-3f5b7d9e1a2c";
const USER = "0c8f6a4e-3a0b-4c9e-8a43-5d1f2e9b7c10";

const h = vi.hoisted(() => ({
	entitled: true,
	rows: {} as Record<string, unknown[]>,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/rpc/base", () => ({ query: { handler: (fn: unknown) => fn } }));
vi.mock("@/lib/authz/guard", () => ({
	authorizeQuiet: vi.fn(async () => ({
		credential: "session",
		userId: USER,
		orgId: ORG,
		entitlements: { enforcedSso: h.entitled },
	})),
}));
vi.mock("@/lib/authz/entitlements", () => ({
	getEntitlements: (actor: { entitlements: { enforcedSso: boolean } }) => actor.entitlements,
}));
vi.mock("@/lib/db", async () => {
	const { getTableName, isTable } = await import("drizzle-orm");
	return {
		getServiceDb: () => ({
			select: () => ({
				from: (table: unknown) => {
					const rows = h.rows[isTable(table) ? getTableName(table) : "?"] ?? [];
					const result = Promise.resolve(rows);
					return { where: () => Object.assign(result, { limit: async () => rows }) };
				},
			}),
		}),
	};
});

import { isActiveOrgOwner, readSsoEnforcement } from "@/lib/rpc/procedures/sso-enforcement";

beforeEach(() => {
	h.entitled = true;
	h.rows = {
		org_sign_in_policy: [{ enforced: true }],
		member: [{ role: "owner" }],
		sso_provider: [{ domain: "Acme.test, eu.acme.test" }, { domain: "acme.test" }],
	};
});

describe("readSsoEnforcement", () => {
	it("answers an entitled owner's organization", async () => {
		expect(await readSsoEnforcement()).toEqual({
			entitled: true,
			enforced: true,
			readOnly: false,
			canManage: true,
			ownerEmailCodeBypass: true,
			verifiedProviders: 2,
			verifiedDomains: ["acme.test", "eu.acme.test"],
		});
	});

	it("reads a missing policy row as not enforced", async () => {
		h.rows.org_sign_in_policy = [];
		expect(await readSsoEnforcement()).toMatchObject({ enforced: false });
	});

	it("lets no one change it without the entitlement, and keeps showing it enforced", async () => {
		h.entitled = false;
		expect(await readSsoEnforcement()).toMatchObject({ entitled: false, enforced: true, readOnly: true, canManage: false });
	});

	it("lets an admin read it and not change it", async () => {
		h.rows.member = [{ role: "admin" }];
		expect(await readSsoEnforcement()).toMatchObject({ canManage: false });
	});
});

describe("isActiveOrgOwner", () => {
	it("reads the role the way the PDP does, and no active row as not an owner", async () => {
		h.rows.member = [{ role: "admin,owner" }];
		expect(await isActiveOrgOwner(USER, ORG)).toBe(true);
		h.rows.member = [];
		expect(await isActiveOrgOwner(USER, ORG)).toBe(false);
	});
});
