// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The read the enforced single sign-on settings show (lib/rpc/procedures/sso-enforcement.ts): what is
// enforced, whether the caller may change it, the verified domains, and — to a caller who may manage
// members — who switching it on would lock out (#8835). The database is a stand-in keyed by table (a
// join by both tables, `member+user`); the SQL runs against Postgres in
// tests/integration/enforced-sso-settings.test.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "a1e5c7d9-2b4f-4e6a-8c0d-3f5b7d9e1a2c";
const USER = "0c8f6a4e-3a0b-4c9e-8a43-5d1f2e9b7c10";
const CHANGED_AT = new Date("2026-12-05T10:00:00Z");

const h = vi.hoisted(() => ({
	entitled: true,
	managesMembers: true,
	asked: [] as unknown[],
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
vi.mock("@/lib/authz", () => ({
	getPdp: () => ({
		can: async (_actor: unknown, action: unknown, resource: unknown) => {
			h.asked.push([action, resource]);
			return { allowed: h.managesMembers };
		},
	}),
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
					const name = (t: unknown) => (isTable(t) ? getTableName(t) : "?");
					const where = (key: string) => () => {
						const rows = h.rows[key] ?? [];
						return Object.assign(Promise.resolve(rows), { limit: async () => rows });
					};
					return {
						where: where(name(table)),
						innerJoin: (joined: unknown) => ({ where: where(`${name(table)}+${name(joined)}`) }),
					};
				},
			}),
		}),
	};
});

import { isActiveOrgOwner, type LockoutCandidate, lockoutOf, readSsoEnforcement } from "@/lib/rpc/procedures/sso-enforcement";

/** An active member of the organization, as the lock-out read sees one. */
function candidate(n: number, email: string, role = "member", name: string | null = `Member ${n}`): LockoutCandidate {
	return { userId: `u-${String(n).padStart(3, "0")}`, name, email, role };
}

beforeEach(() => {
	h.entitled = true;
	h.managesMembers = true;
	h.asked = [];
	h.rows = {
		org_sign_in_policy: [{ enforced: true, updatedAt: CHANGED_AT, updatedById: USER }],
		user: [{ name: "Ana Petrova", email: "ana@acme.test" }],
		member: [{ role: "owner" }],
		sso_provider: [{ domain: "Acme.test, eu.acme.test" }, { domain: "acme.test" }],
		"member+user": [
			candidate(1, "owner@gmail.test", "owner", "Olga"),
			candidate(2, "out@Gmail.test", "member", "Zed"),
			candidate(3, "in@ACME.test", "admin", null),
			candidate(4, "linked@eu.acme.test", "member", "Lin"),
		],
		"account+sso_provider": [{ userId: "u-004" }],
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
			updatedAt: CHANGED_AT,
			updatedBy: { name: "Ana Petrova", email: "ana@acme.test" },
			wouldLockOut: {
				count: 2,
				byReason: { outside_verified_domains: 1, no_sso_identity: 1 },
				members: [
					{ userId: "u-003", name: null, email: "in@ACME.test", reason: "no_sso_identity" },
					{ userId: "u-002", name: "Zed", email: "out@Gmail.test", reason: "outside_verified_domains" },
				],
			},
		});
		expect(h.asked).toEqual([["manage_members", { type: "member" }]]);
	});

	it("names nobody to a caller who may not manage members", async () => {
		h.managesMembers = false;
		expect(await readSsoEnforcement()).toMatchObject({ wouldLockOut: null });
	});

	it("reads a missing policy row as not enforced, changed by nobody", async () => {
		h.rows.org_sign_in_policy = [];
		expect(await readSsoEnforcement()).toMatchObject({ enforced: false, updatedAt: null, updatedBy: null });
	});

	it("names nobody as the author once their account is gone, and no one for a blank name", async () => {
		h.rows.user = [];
		expect(await readSsoEnforcement()).toMatchObject({ updatedAt: CHANGED_AT, updatedBy: null });
		h.rows.user = [{ name: "  ", email: "ana@acme.test" }];
		expect(await readSsoEnforcement()).toMatchObject({ updatedBy: { name: null, email: "ana@acme.test" } });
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

describe("lockoutOf", () => {
	const DOMAINS = ["acme.test"];

	it("lists a member outside the verified domains, whatever the case of the address", () => {
		expect(lockoutOf([candidate(1, "x@Gmail.Test")], DOMAINS, new Set())).toEqual({
			count: 1,
			byReason: { outside_verified_domains: 1, no_sso_identity: 0 },
			members: [{ userId: "u-001", name: "Member 1", email: "x@Gmail.Test", reason: "outside_verified_domains" }],
		});
		expect(lockoutOf([candidate(1, "no-at-sign")], DOMAINS, new Set()).members[0]?.reason).toBe("outside_verified_domains");
	});

	it("lists a member inside a verified domain with no SSO identity, and not one who has one", () => {
		const members = [candidate(1, "a@ACME.test"), candidate(2, "b@acme.test")];
		expect(lockoutOf(members, DOMAINS, new Set(["u-002"]))).toEqual({
			count: 1,
			byReason: { outside_verified_domains: 0, no_sso_identity: 1 },
			members: [{ userId: "u-001", name: "Member 1", email: "a@ACME.test", reason: "no_sso_identity" }],
		});
	});

	it("never lists an owner, even one with no SSO identity outside every domain", () => {
		const members = [candidate(1, "o@gmail.test", "owner"), candidate(2, "o2@gmail.test", "member,owner")];
		expect(lockoutOf(members, DOMAINS, new Set())).toEqual({
			count: 0,
			byReason: { outside_verified_domains: 0, no_sso_identity: 0 },
			members: [],
		});
	});

	it("counts every member and names only the first fifty, by name then email", () => {
		const members = Array.from({ length: 73 }, (_, i) => candidate(72 - i, `m${72 - i}@gmail.test`));
		const lockout = lockoutOf(members, DOMAINS, new Set());
		expect(lockout.count).toBe(73);
		expect(lockout.members).toHaveLength(50);
		// The split counts all 73, not only the 50 named.
		expect(lockout.byReason).toEqual({ outside_verified_domains: 73, no_sso_identity: 0 });
		expect(lockout.members[0]?.name).toBe("Member 0");
		expect(lockout.members.map((m) => m.name)).toEqual([...lockout.members.map((m) => m.name)].sort());
	});

	it("orders equal names by email, then by id", () => {
		const members = [
			candidate(3, "b@gmail.test", "member", "Same"),
			candidate(2, "a@gmail.test", "member", "Same"),
			candidate(1, "a@gmail.test", "member", "Same"),
			candidate(4, "a@gmail.test", "member", "Same"),
		];
		expect(lockoutOf(members, DOMAINS, new Set(), 10).members.map((m) => m.userId)).toEqual(["u-001", "u-002", "u-004", "u-003"]);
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
