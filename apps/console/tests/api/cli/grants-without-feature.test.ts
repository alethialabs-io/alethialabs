// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The CLI grant routes in an organization WITHOUT the `customRoles` plan feature. Only a write that
// widens access needs the feature (lib/authz/access-write.ts): an allow grant answers 402, while a
// deny grant and a revoke go through for a caller with `member:manage_members` — the same rule the
// assignGrant and revokeGrant actions apply (tests/actions/grants.test.ts). The caller's PDP check is
// stubbed per case; the entitlement math stays real.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	db: {},
	denied: false,
	removeScopedGrant: vi.fn(async (_grant: unknown) => undefined),
	syncScopedGrant: vi.fn(async (_grant: unknown) => undefined),
}));

vi.mock("@/lib/authz/guard", () => ({
	authorizeCli: async () =>
		h.denied
			? { error: Response.json({ error: "Forbidden" }, { status: 403 }) }
			: { actor: { userId: "user-1", orgId: "org-1", entitlements: { customRoles: false } } },
}));
vi.mock("@/lib/authz", () => ({ getPdp: () => ({ can: async () => ({ allowed: true }) }) }));
vi.mock("@/lib/authz/role-permissions", () => ({ rolePermissionKeys: async () => [] }));
vi.mock("@/lib/authz/tuple-sync", () => ({
	getTupleSync: () => ({ syncScopedGrant: h.syncScopedGrant, removeScopedGrant: h.removeScopedGrant }),
}));
vi.mock("@/lib/authz/activity", () => ({ recordActivity: vi.fn() }));
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/db", () => ({ getServiceDb: () => h.db }));
// The target rules (lib/authz/access-guards.ts) pass here unless a case says otherwise; each runs
// against real Postgres in tests/integration/access-narrowing-without-feature.test.ts.
vi.mock("@/lib/authz/access-guards", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz/access-guards")>()),
	grantCreateRefusal: vi.fn(async () => null),
	grantRevokeRefusal: vi.fn(async () => null),
}));
// Every grant is bound to the org here; the binding refusals run against real Postgres in
// tests/integration/grant-org-binding.test.ts.
vi.mock("@/lib/authz/grant-binding", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz/grant-binding")>()),
	grantBindingViolation: vi.fn(async () => null),
}));

import { DELETE } from "@/app/api/cli/grants/[id]/route";
import { grantCreateRefusal, grantRevokeRefusal } from "@/lib/authz/access-guards";
import { POST } from "@/app/api/cli/grants/route";

const PRINCIPAL = "11111111-1111-4111-8111-111111111111";
const GRANT = "33333333-3333-4333-8333-333333333333";

/** The org's stored allow grant the revoke cases select. */
const STORED = {
	id: GRANT,
	org_id: "org-1",
	principal_type: "user",
	principal_id: PRINCIPAL,
	effect: "allow",
	role_id: null,
	permission_key: "project:view",
	resource_type: "org",
	resource_id: null,
};

/**
 * A drizzle-ish chain: a `select` resolves to `selected` (the stored grant, or an active member row),
 * an `insert` to the created grant; inserts and deletes are counted.
 */
function makeDb(selected: unknown[]) {
	const insertSpy = vi.fn();
	const deleteSpy = vi.fn();
	function chain(result: unknown[]) {
		const c: Record<string, unknown> = {};
		for (const m of ["from", "leftJoin", "where", "orderBy", "limit", "values", "returning"]) {
			c[m] = () => c;
		}
		c.then = (resolve: (v: unknown) => void) => resolve(result);
		return c;
	}
	h.db = {
		select: () => chain(selected),
		insert: () => {
			insertSpy();
			return chain([{ ...STORED, effect: "deny" }]);
		},
		delete: () => {
			deleteSpy();
			return chain([]);
		},
	};
	return { insertSpy, deleteSpy };
}

/** The request `alethia grants add` sends. */
function addRequest(body: Record<string, unknown>): Request {
	return new Request("https://console.local/api/cli/grants", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

/** Calls `alethia grants remove <id>`'s DELETE. */
function revoke(id: string): Promise<Response> {
	return DELETE(new Request(`https://console.local/api/cli/grants/${id}`, { method: "DELETE" }), {
		params: Promise.resolve({ id }),
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	h.denied = false;
});

describe("the CLI grant routes without the customRoles feature", () => {
	it("POST answers 402 to an ALLOW grant and inserts nothing", async () => {
		const db = makeDb([{ status: "active" }]);
		const res = await POST(
			addRequest({ principal_type: "user", principal_id: PRINCIPAL, effect: "allow", permission_key: "project:view" }),
		);
		expect(res.status).toBe(402);
		expect(await res.json()).toEqual({ error: "Access management requires an Enterprise license." });
		expect(db.insertSpy).not.toHaveBeenCalled();
		expect(h.syncScopedGrant).not.toHaveBeenCalled();
	});

	it("POST answers 402 to a request that leaves the effect out: it defaults to allow", async () => {
		const db = makeDb([{ status: "active" }]);
		const res = await POST(
			addRequest({ principal_type: "user", principal_id: PRINCIPAL, permission_key: "project:view" }),
		);
		expect(res.status).toBe(402);
		expect(db.insertSpy).not.toHaveBeenCalled();
	});

	it("POST creates a DENY grant (201) and syncs its tuples", async () => {
		const db = makeDb([{ status: "active" }]);
		const res = await POST(
			addRequest({ principal_type: "user", principal_id: PRINCIPAL, effect: "deny", permission_key: "project:view" }),
		);
		expect(res.status).toBe(201);
		expect(db.insertSpy).toHaveBeenCalledTimes(1);
		expect(h.syncScopedGrant).toHaveBeenCalledWith(expect.objectContaining({ effect: "deny" }));
	});

	it("DELETE revokes the org's grant (200), deletes the row and removes its tuples", async () => {
		const db = makeDb([STORED]);
		const res = await revoke(GRANT);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, state: "revoked" });
		expect(db.deleteSpy).toHaveBeenCalledTimes(1);
		expect(h.removeScopedGrant).toHaveBeenCalledWith(
			expect.objectContaining({ orgId: "org-1", effect: "allow", permissionKey: "project:view" }),
		);
	});

	it("DELETE of a grant the org does not hold (another org's, or gone) deletes nothing", async () => {
		const db = makeDb([]);
		const res = await revoke(GRANT);
		expect(res.status).toBe(200);
		expect(db.deleteSpy).not.toHaveBeenCalled();
		expect(h.removeScopedGrant).not.toHaveBeenCalled();
	});

	it("DELETE answers `propagating` when removing the grant's tuples fails; the row is still deleted", async () => {
		vi.useFakeTimers();
		try {
			const db = makeDb([STORED]);
			h.removeScopedGrant.mockRejectedValueOnce(new Error("store down"));
			const res = await revoke(GRANT);
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ ok: true, state: "propagating" });
			expect(db.deleteSpy).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		["membership_grant", 409],
		["restore_exceeds_privilege", 403],
		["owner_target", 403],
	] as const)("DELETE answers a refused revoke (%s) with %i, its sentence and reason, and deletes nothing", async (code, status) => {
		const db = makeDb([STORED]);
		vi.mocked(grantRevokeRefusal).mockResolvedValueOnce(code);
		const res = await revoke(GRANT);
		expect(res.status).toBe(status);
		expect(await res.json()).toEqual(expect.objectContaining({ reason: code, error: expect.any(String) }));
		expect(db.deleteSpy).not.toHaveBeenCalled();
		expect(h.removeScopedGrant).not.toHaveBeenCalled();
	});

	it.each([
		["membership_role_grant", 409],
		["deny_exceeds_privilege", 403],
		["owner_target", 403],
		["manager_lockout", 409],
	] as const)("POST answers a refused write (%s) with %i and inserts nothing", async (code, status) => {
		const db = makeDb([{ status: "active" }]);
		vi.mocked(grantCreateRefusal).mockResolvedValueOnce(code);
		const res = await POST(
			addRequest({ principal_type: "user", principal_id: PRINCIPAL, effect: "deny", permission_key: "member:manage_members" }),
		);
		expect(res.status).toBe(status);
		expect((await res.json()).reason).toBe(code);
		expect(db.insertSpy).not.toHaveBeenCalled();
	});

	it("a caller without manage_members is refused both, before any write", async () => {
		h.denied = true;
		const db = makeDb([STORED]);
		expect((await revoke(GRANT)).status).toBe(403);
		const res = await POST(
			addRequest({ principal_type: "user", principal_id: PRINCIPAL, effect: "deny", permission_key: "project:view" }),
		);
		expect(res.status).toBe(403);
		expect(db.deleteSpy).not.toHaveBeenCalled();
		expect(db.insertSpy).not.toHaveBeenCalled();
	});
});
