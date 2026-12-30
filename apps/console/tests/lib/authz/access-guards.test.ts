// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The target rules for grant and custom-role writes (lib/authz/access-guards.ts), one describe per
// rule, against a stubbed database: each query resolves to the rows registered for the table it reads.
// The ceiling helpers and the role bundles are stubbed per case — except where the case is that the
// ceiling is NOT consulted (an owner's way out), where the stub would refuse and must not be called.
// The ceiling itself, measured without the rows being removed, runs against real Postgres in
// tests/integration/access-narrowing-without-feature.test.ts, as do these rules.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ rows: new Map<unknown, unknown[]>() }));

vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => {
			let table: unknown;
			const chain: Record<string, unknown> = {
				from: (t: unknown) => {
					table = t;
					return chain;
				},
				innerJoin: () => chain,
				where: () => chain,
				then: (resolve: (v: unknown) => void) => resolve(h.rows.get(table) ?? []),
			};
			return chain;
		},
	}),
}));
vi.mock("@/lib/authz/ceiling", () => ({
	actorCanGrant: vi.fn(),
	actorHoldsAllKeysWithout: vi.fn(),
	keysWithinScopeCeiling: vi.fn(),
}));
vi.mock("@/lib/authz/role-permissions", () => ({ rolePermissionKeys: vi.fn() }));

import {
	accessGuardHttp,
	accessGuardRefusal,
	grantCreateRefusal,
	grantRevokeRefusal,
	isAccessGuardCode,
	MANAGE_MEMBERS_KEY,
	restoreRefusal,
	roleWidenRefusal,
} from "@/lib/authz/access-guards";
import { actorCanGrant, actorHoldsAllKeysWithout, keysWithinScopeCeiling } from "@/lib/authz/ceiling";
import { type GrantFacts, hasMembershipShape, isMembershipGrant } from "@/lib/authz/membership-grant";
import { BUILTIN_ROLE_IDS } from "@/lib/authz/registry";
import { rolePermissionKeys } from "@/lib/authz/role-permissions";
import type { Actor } from "@/lib/authz/types";
import { grants, member, teamMember } from "@/lib/db/schema";

const ORG = "org-1";
const OWNER = "u-owner";
const OWNER2 = "u-owner-2";
const ADMIN = "u-admin";
const OTHER = "u-other";

/** The actor `userId` in {@link ORG}. */
function actor(userId: string): Actor {
	return { credential: "session", userId, orgId: ORG };
}

/** An org-wide single-permission grant of `effect` to user `principalId`. */
function grant(principalId: string, effect: "allow" | "deny", permissionKey: string, over: Partial<GrantFacts> = {}): GrantFacts {
	return {
		principalType: "user",
		principalId,
		effect,
		roleId: null,
		permissionKey,
		resourceType: "org",
		resourceId: null,
		...over,
	};
}

/** Registers the org's member rows: one active owner (OWNER) and an active admin, plus `extra`. */
function members(extra: { userId: string; role: string; status: string }[] = []): void {
	h.rows.set(member, [
		{ userId: OWNER, role: "owner", status: "active" },
		{ userId: ADMIN, role: "admin", status: "active" },
		{ userId: OTHER, role: "viewer", status: "active" },
		...extra,
	]);
}

beforeEach(() => {
	vi.clearAllMocks();
	h.rows.clear();
	members();
	vi.mocked(actorCanGrant).mockResolvedValue(true);
	vi.mocked(actorHoldsAllKeysWithout).mockResolvedValue(true);
	vi.mocked(keysWithinScopeCeiling).mockResolvedValue(true);
	vi.mocked(rolePermissionKeys).mockResolvedValue([]);
});

describe("membership_grant — a member's role grant is never revoked through the grants API", () => {
	it("recognises exactly the user's org-wide allow of the built-in role they currently hold", () => {
		const membership = grant(OTHER, "allow", "", { roleId: BUILTIN_ROLE_IDS.viewer, permissionKey: null });
		const current = BUILTIN_ROLE_IDS.viewer;
		expect(isMembershipGrant(membership, current)).toBe(true);
		expect(isMembershipGrant(membership, BUILTIN_ROLE_IDS.admin)).toBe(false);
		expect(isMembershipGrant(membership, null)).toBe(false);
		expect(isMembershipGrant({ ...membership, principalType: "team" }, current)).toBe(false);
		expect(isMembershipGrant({ ...membership, effect: "deny" }, current)).toBe(false);
		expect(isMembershipGrant({ ...membership, resourceType: "project", resourceId: "p-1" }, current)).toBe(false);
		expect(isMembershipGrant(grant(OTHER, "allow", "project:view"), current)).toBe(false);
		expect(hasMembershipShape({ ...membership, roleId: "00000000-0000-4000-8000-00000000c0de" })).toBe(false);
		expect(hasMembershipShape({ ...membership, roleId: BUILTIN_ROLE_IDS.owner })).toBe(true);
	});

	it("refuses the revoke of the member's current role grant, for an owner too", async () => {
		const membership = grant(OTHER, "allow", "", { roleId: BUILTIN_ROLE_IDS.viewer, permissionKey: null });
		expect(await grantRevokeRefusal(actor(OWNER), membership)).toBe("membership_grant");
	});

	it("lets an EXTRA org-wide built-in role allow be revoked: it is not the member's role grant", async () => {
		const extra = grant(OTHER, "allow", "", { roleId: BUILTIN_ROLE_IDS.admin, permissionKey: null });
		expect(await grantRevokeRefusal(actor(OWNER), extra)).toBeNull();
	});
});

describe("membership_role_grant — the grants API creates no org-wide built-in role allow", () => {
	it("refuses one for any user, any built-in role, an owner asking", async () => {
		for (const roleId of Object.values(BUILTIN_ROLE_IDS)) {
			const g = grant(OTHER, "allow", "", { roleId, permissionKey: null });
			expect(await grantCreateRefusal(actor(OWNER), g)).toBe("membership_role_grant");
		}
	});

	it("leaves a built-in role on one resource, a team's, a custom role's and a deny alone", async () => {
		const base = grant(OTHER, "allow", "", { roleId: BUILTIN_ROLE_IDS.viewer, permissionKey: null });
		expect(await grantCreateRefusal(actor(OWNER), { ...base, resourceType: "project", resourceId: "p-1" })).toBeNull();
		expect(await grantCreateRefusal(actor(OWNER), { ...base, principalType: "team", principalId: "t-1" })).toBeNull();
		expect(await grantCreateRefusal(actor(OWNER), { ...base, roleId: "00000000-0000-4000-8000-00000000c0de" })).toBeNull();
		expect(await grantCreateRefusal(actor(OWNER), { ...base, effect: "deny" })).toBeNull();
	});
});

describe("deny_exceeds_privilege — a deny is within the actor's own permissions", () => {
	it("refuses a deny of a permission the actor cannot grant", async () => {
		vi.mocked(actorCanGrant).mockResolvedValue(false);
		expect(await grantCreateRefusal(actor(ADMIN), grant(OTHER, "deny", "billing:manage_billing"))).toBe(
			"deny_exceeds_privilege",
		);
		expect(actorCanGrant).toHaveBeenCalledWith(actor(ADMIN), null, "billing:manage_billing");
	});

	it("allows a deny within the actor's permissions, and never rules an allow", async () => {
		expect(await grantCreateRefusal(actor(ADMIN), grant(OTHER, "deny", "project:deploy"))).toBeNull();
		vi.mocked(actorCanGrant).mockResolvedValue(false);
		expect(await grantCreateRefusal(actor(ADMIN), grant(OTHER, "allow", "project:deploy"))).toBeNull();
	});

	it("does not ask the ceiling of an active owner acting for themselves", async () => {
		vi.mocked(actorCanGrant).mockResolvedValue(false);
		expect(await grantCreateRefusal(actor(OWNER), grant(OWNER, "deny", "billing:manage_billing"))).toBeNull();
		expect(actorCanGrant).not.toHaveBeenCalled();
	});

	it("asks it of an owner's agent or service token: only the owner's session or CLI skips it", async () => {
		vi.mocked(actorCanGrant).mockResolvedValue(false);
		for (const credential of ["service_token", "agent_oauth", "agent_in_app"] as const) {
			const other: Actor = { credential, userId: OWNER, orgId: ORG };
			expect(await grantCreateRefusal(other, grant(OTHER, "deny", "billing:manage_billing"))).toBe(
				"deny_exceeds_privilege",
			);
		}
		const cli: Actor = { credential: "cli_session", userId: OWNER, orgId: ORG };
		expect(await grantCreateRefusal(cli, grant(OTHER, "deny", "billing:manage_billing"))).toBeNull();
	});

	it("still holds an owner to their credential's scope ceiling", async () => {
		vi.mocked(keysWithinScopeCeiling).mockResolvedValue(false);
		expect(await grantCreateRefusal(actor(OWNER), grant(OTHER, "deny", "billing:manage_billing"))).toBe(
			"deny_exceeds_privilege",
		);
		expect(keysWithinScopeCeiling).toHaveBeenCalledWith(actor(OWNER), ["billing:manage_billing"]);
	});
});

describe("restore_exceeds_privilege — giving back what a deny excluded is within the actor's own permissions", () => {
	it("refuses revoking a deny of a permission the actor does not hold without it", async () => {
		vi.mocked(actorHoldsAllKeysWithout).mockResolvedValue(false);
		const deny = grant(OTHER, "deny", "billing:manage_billing", { id: "g-deny" });
		expect(await grantRevokeRefusal(actor(ADMIN), deny)).toBe("restore_exceeds_privilege");
		// Measured on the keys the deny excludes, leaving out the deny being revoked.
		expect(actorHoldsAllKeysWithout).toHaveBeenCalledWith(actor(ADMIN), ["billing:manage_billing"], ["g-deny"]);
	});

	it("lets an active owner revoke any deny without asking the ceiling — one on themselves included", async () => {
		vi.mocked(actorHoldsAllKeysWithout).mockResolvedValue(false);
		for (const principal of [OWNER, ADMIN, OTHER]) {
			const deny = grant(principal, "deny", "billing:manage_billing", { id: `g-${principal}` });
			expect(await grantRevokeRefusal(actor(OWNER), deny)).toBeNull();
		}
		expect(actorHoldsAllKeysWithout).not.toHaveBeenCalled();
		// … within their credential's scope.
		vi.mocked(keysWithinScopeCeiling).mockResolvedValue(false);
		expect(await grantRevokeRefusal(actor(OWNER), grant(OWNER, "deny", "billing:manage_billing"))).toBe(
			"restore_exceeds_privilege",
		);
	});

	it("never lets a non-owner lift a deny that reaches them, however much they hold without it", async () => {
		// The ceiling without the deny would say yes: the refusal must not depend on it.
		vi.mocked(actorHoldsAllKeysWithout).mockResolvedValue(true);
		const direct = grant(ADMIN, "deny", "project:delete", { id: "g-direct" });
		expect(await grantRevokeRefusal(actor(ADMIN), direct)).toBe("restore_exceeds_privilege");
		h.rows.set(teamMember, [{ userId: ADMIN }]);
		const viaTeam = grant("t-1", "deny", "project:delete", { id: "g-team", principalType: "team" });
		expect(await grantRevokeRefusal(actor(ADMIN), viaTeam)).toBe("restore_exceeds_privilege");
		expect(
			await restoreRefusal(actor(ADMIN), ["project:delete"], [{ id: "g-role", principalType: "user", principalId: ADMIN }]),
		).toBe("restore_exceeds_privilege");
		expect(actorHoldsAllKeysWithout).not.toHaveBeenCalled();
		// The owner's session lifts it.
		expect(await grantRevokeRefusal(actor(OWNER), direct)).toBeNull();
	});

	it("does not hold an allow's revoke to the ceiling: it only narrows", async () => {
		vi.mocked(actorCanGrant).mockResolvedValue(false);
		expect(await grantRevokeRefusal(actor(ADMIN), grant(OTHER, "allow", "billing:manage_billing"))).toBeNull();
	});

	it("holds a role write to the ceiling on exactly the keys it gives back, without its denies", async () => {
		const denies = [{ id: "g-1", principalType: "user", principalId: OTHER }];
		expect(await restoreRefusal(actor(ADMIN), [], denies)).toBeNull();
		expect(actorHoldsAllKeysWithout).not.toHaveBeenCalled();
		vi.mocked(actorHoldsAllKeysWithout).mockResolvedValue(false);
		expect(await restoreRefusal(actor(ADMIN), ["billing:manage_billing"], denies)).toBe("restore_exceeds_privilege");
		expect(actorHoldsAllKeysWithout).toHaveBeenCalledWith(actor(ADMIN), ["billing:manage_billing"], ["g-1"]);
		// An active owner gives back anything.
		expect(await restoreRefusal(actor(OWNER), ["billing:manage_billing"], denies)).toBeNull();
	});
});

describe("owner_target — only an owner may deny or revoke for an owner", () => {
	it("refuses an admin's deny of an owner, and an admin's revoke of an owner's grant", async () => {
		expect(await grantCreateRefusal(actor(ADMIN), grant(OWNER, "deny", "project:deploy"))).toBe("owner_target");
		expect(await grantRevokeRefusal(actor(ADMIN), grant(OWNER, "allow", "project:deploy"))).toBe("owner_target");
	});

	it("reaches an owner through a team", async () => {
		h.rows.set(teamMember, [{ userId: OTHER }, { userId: OWNER }]);
		expect(
			await grantCreateRefusal(actor(ADMIN), grant("team-1", "deny", "project:deploy", { principalType: "team" })),
		).toBe("owner_target");
	});

	it("lets an owner deny another owner", async () => {
		members([{ userId: OWNER2, role: "owner", status: "active" }]);
		expect(await grantCreateRefusal(actor(OWNER), grant(OWNER2, "deny", "project:deploy"))).toBeNull();
	});

	it("does not count a suspended owner", async () => {
		members([{ userId: OWNER2, role: "owner", status: "suspended" }]);
		expect(await grantCreateRefusal(actor(ADMIN), grant(OWNER2, "deny", "project:deploy"))).toBeNull();
	});

	it("refuses adding a key to a role that a deny grant on an owner uses, for an admin", async () => {
		h.rows.set(grants, [{ principalType: "user", principalId: OWNER, resourceType: "org" }]);
		expect(await roleWidenRefusal(actor(ADMIN), "role-1", ["project:deploy"])).toBe("owner_target");
	});
});

describe("manager_lockout — nobody loses the last way to manage members", () => {
	it("refuses a deny of member:manage_members to yourself, even as an owner", async () => {
		expect(await grantCreateRefusal(actor(OWNER), grant(OWNER, "deny", MANAGE_MEMBERS_KEY))).toBe("manager_lockout");
	});

	it("refuses a deny of member:manage_members to the last active owner", async () => {
		members([{ userId: OWNER2, role: "owner", status: "active" }]);
		// OWNER2 already lost the key to an org-wide deny, so OWNER is the last.
		h.rows.set(grants, [{ principalType: "user", principalId: OWNER2 }]);
		expect(await grantCreateRefusal(actor(OWNER2), grant(OWNER, "deny", MANAGE_MEMBERS_KEY))).toBe("manager_lockout");
	});

	it("allows it while another active owner keeps the key", async () => {
		members([{ userId: OWNER2, role: "owner", status: "active" }]);
		expect(await grantCreateRefusal(actor(OWNER2), grant(OWNER, "deny", MANAGE_MEMBERS_KEY))).toBeNull();
	});

	it("reads a deny of a role that holds the key the same way", async () => {
		vi.mocked(rolePermissionKeys).mockResolvedValue(["member:view", MANAGE_MEMBERS_KEY]);
		expect(
			await grantCreateRefusal(actor(OWNER), grant(OWNER, "deny", "", { roleId: "role-1", permissionKey: null })),
		).toBe("manager_lockout");
	});

	it("does not rule a deny scoped to one resource, or one that leaves the key alone", async () => {
		expect(
			await grantCreateRefusal(
				actor(OWNER),
				grant(OWNER, "deny", MANAGE_MEMBERS_KEY, { resourceType: "project", resourceId: "p-1" }),
			),
		).toBeNull();
		expect(await grantCreateRefusal(actor(OWNER), grant(OWNER, "deny", "project:deploy"))).toBeNull();
	});

	it("refuses adding member:manage_members to a role an org-wide deny on the actor uses", async () => {
		h.rows.set(grants, [{ principalType: "user", principalId: OWNER, resourceType: "org" }]);
		expect(await roleWidenRefusal(actor(OWNER), "role-1", [MANAGE_MEMBERS_KEY])).toBe("manager_lockout");
		expect(await roleWidenRefusal(actor(OWNER), "role-1", ["project:deploy"])).toBeNull();
	});

	it("asks nothing of a role no deny grant uses", async () => {
		expect(await roleWidenRefusal(actor(ADMIN), "role-1", [MANAGE_MEMBERS_KEY])).toBeNull();
	});
});

describe("the answers", () => {
	it("are a conflict carrying the code on the console, and a status with the same sentence on the CLI", () => {
		const refusal = accessGuardRefusal("owner_target");
		expect(refusal).toMatchObject({ kind: "conflict", code: "owner_target" });
		expect(accessGuardHttp("owner_target")).toEqual({
			status: 403,
			body: { error: refusal.message, reason: "owner_target" },
		});
		expect(accessGuardHttp("membership_grant").status).toBe(409);
		expect(accessGuardHttp("manager_lockout").status).toBe(409);
	});

	it("recognise their own codes only", () => {
		expect(isAccessGuardCode("manager_lockout")).toBe(true);
		expect(isAccessGuardCode("not_found")).toBe(false);
		expect(isAccessGuardCode(undefined)).toBe(false);
	});
});
