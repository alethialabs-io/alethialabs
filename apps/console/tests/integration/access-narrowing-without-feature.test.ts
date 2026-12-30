// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: an organization WITHOUT the `customRoles` plan feature — one that had it and moved to
// a plan without it — can still take back the access its grants and custom roles give. Only a write
// that widens access needs the feature (lib/authz/access-write.ts): revoking a grant, adding a deny
// grant, removing permissions from a custom role and deleting one go through for a holder of
// `member:manage_members`, against the REAL authorization stack (real authorize / authorizeQuiet →
// real community PDP → real grants, role and role_permission rows). A widening write is still
// refused with the upsell, a member without `manage_members` is still refused, and another org's
// grant or role is never touched.
//
// The second half holds the TARGET rules (lib/authz/access-guards.ts) that apply on every plan: a
// member's role grant is not revoked here, a deny and a deny's revoke stay within the actor's own
// permissions, only an owner targets an owner, and nobody takes member:manage_members from
// themselves. The CLI role routes answer the same, and never touch another org's role.
//
// The actors are injected through the real actor-context seam (runWithActor) with the feature OFF,
// and the org has no billing record, so in the enterprise edition the ee/ port would refuse too. The
// CLI routes authenticate a bearer token; the actor it resolves is injected, and the rest of the
// route runs for real. Unique ids per run; cleaned up.

import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted((): { cliActor: import("@/lib/authz/types").Actor | null } => ({ cliActor: null }));
vi.mock("@/lib/authz/guard", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/authz/guard")>();
	return {
		...real,
		authorizeCli: async () => {
			if (!h.cliActor) throw new Error("test: no CLI actor set");
			return { actor: h.cliActor };
		},
	};
});

import { POST as postGrantRoute } from "@/app/api/cli/grants/route";
import { DELETE as deleteRoleRoute, PUT as putRoleRoute } from "@/app/api/cli/roles/[id]/route";
import { assignGrant, listAccessGrants, revokeGrant } from "@/app/server/actions/grants";
import { deleteRole, updateRole } from "@/app/server/actions/roles";
import { runWithActor } from "@/lib/authz/actor-context";
import { BUILTIN_ROLE_IDS } from "@/lib/authz/registry";
import { seedAuthz } from "@/lib/authz/seed";
import type { Actor } from "@/lib/authz/types";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";
import { getServiceDb } from "@/lib/db";
import {
	authzActivityLog,
	grants,
	member,
	organization,
	role,
	rolePermission,
	user,
} from "@/lib/db/schema";
import { describeIfDb, purgeAuthzActivityLog } from "./db";

const ORG = randomUUID();
const OTHER_ORG = randomUUID();
const OWNER = randomUUID(); // owner role org-wide: member:manage_members ✓
const VIEWER = randomUUID(); // viewer role org-wide: member:manage_members ✗
const TARGET = randomUUID(); // the member the grants and the custom role are for
const BOSS = randomUUID(); // the org's one ACTIVE OWNER by membership (member.role "owner")
const ADMIN = randomUUID(); // admin role: member:manage_members ✓, billing ✗

/** An actor in `orgId` whose org does NOT have the `customRoles` feature. */
function actorFor(userId: string, orgId: string = ORG): Actor {
	return { credential: "session", userId, orgId, entitlements: { ...COMMUNITY_ENTITLEMENTS, customRoles: false } };
}

/** Seeds one org-wide grant of `roleId` to `principalId` in `orgId`, answering its id. */
async function seedRoleGrant(principalId: string, roleId: string, orgId: string = ORG): Promise<string> {
	const [row] = await getServiceDb()
		.insert(grants)
		.values({
			org_id: orgId,
			principal_type: "user",
			principal_id: principalId,
			effect: "allow",
			role_id: roleId,
			resource_type: "org",
			resource_id: null,
		})
		.returning({ id: grants.id });
	return row.id;
}

/** Seeds one org-wide single-permission grant of `effect` to `principalId` in ORG, answering its id. */
async function seedPermissionGrant(principalId: string, permissionKey: string, effect: "allow" | "deny"): Promise<string> {
	const [row] = await getServiceDb()
		.insert(grants)
		.values({
			org_id: ORG,
			principal_type: "user",
			principal_id: principalId,
			effect,
			permission_key: permissionKey,
			resource_type: "org",
			resource_id: null,
		})
		.returning({ id: grants.id });
	return row.id;
}

/** Seeds an org-wide DENY of custom role `roleId` to `principalId` in ORG, answering its id. */
async function seedRoleDeny(principalId: string, roleId: string): Promise<string> {
	const [row] = await getServiceDb()
		.insert(grants)
		.values({
			org_id: ORG,
			principal_type: "user",
			principal_id: principalId,
			effect: "deny",
			role_id: roleId,
			resource_type: "org",
			resource_id: null,
		})
		.returning({ id: grants.id });
	return row.id;
}

/** Calls `alethia roles update <id>`'s PUT as `actor`. */
function putRole(actor: Actor, id: string, body: Record<string, unknown>): Promise<Response> {
	h.cliActor = actor;
	return putRoleRoute(
		new Request(`http://localhost/api/cli/roles/${id}`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
		{ params: Promise.resolve({ id }) },
	);
}

/** Calls `alethia grants add`'s POST as `actor`. */
function postGrantCli(actor: Actor, body: Record<string, unknown>): Promise<Response> {
	h.cliActor = actor;
	return postGrantRoute(
		new Request("http://localhost/api/cli/grants", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
	);
}

/** Calls `alethia roles delete <id>`'s DELETE as `actor`. */
function deleteRoleCli(actor: Actor, id: string): Promise<Response> {
	h.cliActor = actor;
	return deleteRoleRoute(new Request(`http://localhost/api/cli/roles/${id}`, { method: "DELETE" }), {
		params: Promise.resolve({ id }),
	});
}

/** Whether the grant `id` still exists. */
async function grantExists(id: string): Promise<boolean> {
	const rows = await getServiceDb().select({ id: grants.id }).from(grants).where(eq(grants.id, id));
	return rows.length === 1;
}

/** The permission keys of `roleId`, sorted. */
async function permKeysOf(roleId: string): Promise<string[]> {
	const rows = await getServiceDb()
		.select({ key: rolePermission.permission_key })
		.from(rolePermission)
		.where(eq(rolePermission.role_id, roleId));
	return rows.map((r) => r.key).sort();
}

/** Seeds a custom role in `orgId` holding `keys`, answering its id. */
async function seedCustomRole(orgId: string, keys: string[]): Promise<string> {
	const id = randomUUID();
	await getServiceDb().insert(role).values({ id, organization_id: orgId, name: "Deployers", is_builtin: false });
	await getServiceDb()
		.insert(rolePermission)
		.values(keys.map((permission_key) => ({ role_id: id, permission_key })));
	return id;
}

/** Whether the role `id` still exists. */
async function roleExists(id: string): Promise<boolean> {
	const rows = await getServiceDb().select({ id: role.id }).from(role).where(eq(role.id, id));
	return rows.length === 1;
}

describeIfDb("an org without customRoles can still narrow access (revoke, deny, trim, delete)", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		await seedAuthz();
		await db.insert(user).values([
			{ id: OWNER, email: `it-narrow-owner-${OWNER}@example.test` },
			{ id: VIEWER, email: `it-narrow-viewer-${VIEWER}@example.test` },
			{ id: TARGET, email: `it-narrow-target-${TARGET}@example.test` },
			{ id: BOSS, email: `it-narrow-boss-${BOSS}@example.test` },
			{ id: ADMIN, email: `it-narrow-admin-${ADMIN}@example.test` },
		]);
		await db.insert(organization).values([
			{ id: ORG, name: `narrow-${ORG.slice(0, 8)}` },
			{ id: OTHER_ORG, name: `narrow-other-${OTHER_ORG.slice(0, 8)}` },
		]);
		await db.insert(member).values([
			{ organizationId: ORG, userId: OWNER, role: "viewer" },
			{ organizationId: ORG, userId: VIEWER, role: "viewer" },
			{ organizationId: ORG, userId: TARGET, role: "viewer" },
			{ organizationId: ORG, userId: BOSS, role: "owner" },
			{ organizationId: ORG, userId: ADMIN, role: "admin" },
			{ organizationId: OTHER_ORG, userId: TARGET, role: "viewer" },
		]);
	});

	beforeEach(async () => {
		await seedRoleGrant(OWNER, BUILTIN_ROLE_IDS.owner);
		await seedRoleGrant(VIEWER, BUILTIN_ROLE_IDS.viewer);
		await seedRoleGrant(BOSS, BUILTIN_ROLE_IDS.owner);
		await seedRoleGrant(ADMIN, BUILTIN_ROLE_IDS.admin);
	});

	afterEach(async () => {
		const db = getServiceDb();
		await db.delete(grants).where(inArray(grants.org_id, [ORG, OTHER_ORG]));
		await db.delete(role).where(and(inArray(role.organization_id, [ORG, OTHER_ORG]), eq(role.is_builtin, false)));
	});

	afterAll(async () => {
		const db = getServiceDb();
		await db.delete(grants).where(inArray(grants.org_id, [ORG, OTHER_ORG]));
		await db.delete(role).where(inArray(role.organization_id, [ORG, OTHER_ORG]));
		await purgeAuthzActivityLog(inArray(authzActivityLog.org_id, [ORG, OTHER_ORG]));
		await db.delete(member).where(inArray(member.organizationId, [ORG, OTHER_ORG]));
		await db.delete(organization).where(inArray(organization.id, [ORG, OTHER_ORG]));
		await db.delete(user).where(inArray(user.id, [OWNER, VIEWER, TARGET, BOSS, ADMIN]));
	});

	it("an owner REVOKES a grant the org made while it had the feature", async () => {
		const id = await seedPermissionGrant(TARGET, "project:deploy", "allow");
		expect(await runWithActor(actorFor(OWNER), () => revokeGrant({ id }))).toEqual({
			ok: true,
			data: { id, state: "revoked" },
		});
		expect(await grantExists(id)).toBe(false);
	});

	it("an owner ADDS a deny grant, and is refused an allow grant with the upsell", async () => {
		expect(
			await runWithActor(actorFor(OWNER), () =>
				assignGrant({ principalType: "user", principalId: TARGET, effect: "deny", permissionKey: "project:deploy", resourceType: "org" }),
			),
		).toEqual({ ok: true, data: { assigned: true } });
		expect(
			await runWithActor(actorFor(OWNER), () =>
				assignGrant({ principalType: "user", principalId: TARGET, effect: "allow", permissionKey: "project:view", resourceType: "org" }),
			),
		).toMatchObject({ ok: false, error: { kind: "entitlement", feature: "customRoles" } });
		const rows = await getServiceDb()
			.select({ effect: grants.effect })
			.from(grants)
			.where(and(eq(grants.org_id, ORG), eq(grants.principal_id, TARGET)));
		expect(rows).toEqual([{ effect: "deny" }]);
	});

	it("a viewer (no manage_members) is refused a revoke and a deny, and nothing changes", async () => {
		const id = await seedPermissionGrant(TARGET, "project:deploy", "allow");
		expect(await runWithActor(actorFor(VIEWER), () => revokeGrant({ id }))).toMatchObject({
			ok: false,
			error: { kind: "forbidden" },
		});
		expect(
			await runWithActor(actorFor(VIEWER), () =>
				assignGrant({ principalType: "user", principalId: OWNER, effect: "deny", permissionKey: "project:deploy", resourceType: "org" }),
			),
		).toMatchObject({ ok: false, error: { kind: "forbidden" } });
		expect(await grantExists(id)).toBe(true);
	});

	it("revoking another org's grant id is a no-op: that grant survives", async () => {
		const foreign = await seedRoleGrant(TARGET, BUILTIN_ROLE_IDS.operator, OTHER_ORG);
		expect(await runWithActor(actorFor(OWNER), () => revokeGrant({ id: foreign }))).toEqual({
			ok: true,
			data: { id: foreign, state: "revoked" },
		});
		expect(await grantExists(foreign)).toBe(true);
	});

	it("an owner REMOVES a permission from a custom role, and is refused adding one", async () => {
		const roleId = await seedCustomRole(ORG, ["org:view", "project:deploy"]);
		expect(
			await runWithActor(actorFor(OWNER), () => updateRole({ id: roleId, name: "Deployers", permissionKeys: ["org:view"] })),
		).toEqual({ ok: true, data: { id: roleId } });
		expect(await permKeysOf(roleId)).toEqual(["org:view"]);
		expect(
			await runWithActor(actorFor(OWNER), () =>
				updateRole({ id: roleId, name: "Deployers", permissionKeys: ["org:view", "project:destroy"] }),
			),
		).toMatchObject({ ok: false, error: { kind: "entitlement", feature: "customRoles" } });
		expect(await permKeysOf(roleId)).toEqual(["org:view"]);
	});

	it("an owner DELETES a custom role, and the grants assigning it go with it", async () => {
		const roleId = await seedCustomRole(ORG, ["project:deploy"]);
		const assignment = await seedRoleGrant(TARGET, roleId);
		expect(await runWithActor(actorFor(OWNER), () => deleteRole({ id: roleId }))).toEqual({
			ok: true,
			data: { id: roleId, state: "revoked" },
		});
		expect(await roleExists(roleId)).toBe(false);
		expect(await grantExists(assignment)).toBe(false);
	});

	it("a viewer is refused deleting or trimming a custom role, and another org's role is never touched", async () => {
		const roleId = await seedCustomRole(ORG, ["org:view", "project:deploy"]);
		expect(await runWithActor(actorFor(VIEWER), () => deleteRole({ id: roleId }))).toMatchObject({
			ok: false,
			error: { kind: "forbidden" },
		});
		expect(
			await runWithActor(actorFor(VIEWER), () => updateRole({ id: roleId, name: "Deployers", permissionKeys: [] })),
		).toMatchObject({ ok: false, error: { kind: "forbidden" } });
		expect(await permKeysOf(roleId)).toEqual(["org:view", "project:deploy"]);

		const foreign = await seedCustomRole(OTHER_ORG, ["org:view"]);
		await runWithActor(actorFor(OWNER), () => deleteRole({ id: foreign }));
		expect(
			await runWithActor(actorFor(OWNER), () => updateRole({ id: foreign, name: "Deployers", permissionKeys: [] })),
		).toMatchObject({ ok: false, error: { kind: "not-found" } });
		expect(await roleExists(foreign)).toBe(true);
		expect(await permKeysOf(foreign)).toEqual(["org:view"]);
	});

	// ── The target rules, on every plan ─────────────────────────────────────────────────────────

	it("REFUSES revoking a member's role grant: roles change on the Members page", async () => {
		// TARGET's member role is viewer: this row is their role grant.
		const id = await seedRoleGrant(TARGET, BUILTIN_ROLE_IDS.viewer);
		expect(await runWithActor(actorFor(OWNER), () => revokeGrant({ id }))).toMatchObject({
			ok: false,
			error: { kind: "conflict", code: "membership_grant" },
		});
		expect(await grantExists(id)).toBe(true);
	});

	it("an EXTRA org-wide built-in role allow is not the member's role grant: listed and revocable", async () => {
		const roleGrant = await seedRoleGrant(TARGET, BUILTIN_ROLE_IDS.viewer);
		const extra = await seedRoleGrant(TARGET, BUILTIN_ROLE_IDS.operator);
		const listed = await runWithActor(actorFor(BOSS), () => listAccessGrants());
		const ids = listed.map((r) => r.id);
		expect(ids).toContain(extra);
		expect(ids).not.toContain(roleGrant);
		expect(await runWithActor(actorFor(BOSS), () => revokeGrant({ id: extra }))).toEqual({
			ok: true,
			data: { id: extra, state: "revoked" },
		});
		expect(await grantExists(extra)).toBe(false);
		expect(await grantExists(roleGrant)).toBe(true);
	});

	it("REFUSES creating an org-wide built-in role allow, on the console and the CLI: Members sets roles", async () => {
		const owner: Actor = { ...actorFor(BOSS), entitlements: { ...COMMUNITY_ENTITLEMENTS, customRoles: true } };
		expect(
			await runWithActor(owner, () =>
				assignGrant({ principalType: "user", principalId: TARGET, effect: "allow", roleId: BUILTIN_ROLE_IDS.admin, resourceType: "org" }),
			),
		).toMatchObject({ ok: false, error: { kind: "conflict", code: "membership_role_grant" } });
		const res = await postGrantCli(owner, { principal_type: "user", principal_id: TARGET, role_id: BUILTIN_ROLE_IDS.admin });
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({ reason: "membership_role_grant" });
		const rows = await getServiceDb()
			.select({ id: grants.id })
			.from(grants)
			.where(and(eq(grants.org_id, ORG), eq(grants.principal_id, TARGET)));
		expect(rows).toEqual([]);
	});

	// ── An owner always has a way out (the ceilings, measured without the deny being removed) ────

	it("the sole owner denies themselves billing org-wide, then revokes it", async () => {
		expect(
			await runWithActor(actorFor(BOSS), () =>
				assignGrant({
					principalType: "user",
					principalId: BOSS,
					effect: "deny",
					permissionKey: "billing:manage_billing",
					resourceType: "org",
				}),
			),
		).toEqual({ ok: true, data: { assigned: true } });
		const [deny] = await getServiceDb()
			.select({ id: grants.id })
			.from(grants)
			.where(and(eq(grants.org_id, ORG), eq(grants.principal_id, BOSS), eq(grants.effect, "deny")));
		expect(await runWithActor(actorFor(BOSS), () => revokeGrant({ id: deny.id }))).toEqual({
			ok: true,
			data: { id: deny.id, state: "revoked" },
		});
		expect(await grantExists(deny.id)).toBe(false);
	});

	it("an owner revokes a deny an admin placed on another admin's permission", async () => {
		const deny = await seedPermissionGrant(ADMIN, "project:deploy", "deny");
		expect(await runWithActor(actorFor(BOSS), () => revokeGrant({ id: deny }))).toEqual({
			ok: true,
			data: { id: deny, state: "revoked" },
		});
	});

	it("a non-owner's ceiling leaves out the deny being revoked, and only that deny", async () => {
		// The admin holds project:deploy through their role; a deny of it on themselves does not
		// stop them taking that deny back.
		const own = await seedPermissionGrant(ADMIN, "project:deploy", "deny");
		expect(await runWithActor(actorFor(ADMIN), () => revokeGrant({ id: own }))).toEqual({
			ok: true,
			data: { id: own, state: "revoked" },
		});

		// Two denies of the same key: revoking one is measured with the other still in force.
		const roleId = await seedCustomRole(ORG, ["project:deploy"]);
		const viaRole = await seedRoleDeny(ADMIN, roleId);
		const direct = await seedPermissionGrant(ADMIN, "project:deploy", "deny");
		expect(await runWithActor(actorFor(ADMIN), () => revokeGrant({ id: viaRole }))).toMatchObject({
			ok: false,
			error: { kind: "conflict", code: "restore_exceeds_privilege" },
		});
		expect(await grantExists(viaRole)).toBe(true);
		// Deleting the role lifts its deny but not the direct one: still refused.
		expect(await runWithActor(actorFor(ADMIN), () => deleteRole({ id: roleId }))).toMatchObject({
			ok: false,
			error: { kind: "conflict", code: "restore_exceeds_privilege" },
		});
		// With the direct deny gone, the role's deny is measured away and the delete goes through.
		expect(await runWithActor(actorFor(BOSS), () => revokeGrant({ id: direct }))).toMatchObject({ ok: true });
		expect(await runWithActor(actorFor(ADMIN), () => deleteRole({ id: roleId }))).toEqual({
			ok: true,
			data: { id: roleId, state: "revoked" },
		});
		expect(await grantExists(viaRole)).toBe(false);
	});

	it("an admin may not DENY, nor REVOKE a deny of, a permission it does not hold (billing)", async () => {
		expect(
			await runWithActor(actorFor(ADMIN), () =>
				assignGrant({
					principalType: "user",
					principalId: TARGET,
					effect: "deny",
					permissionKey: "billing:manage_billing",
					resourceType: "org",
				}),
			),
		).toMatchObject({ ok: false, error: { kind: "conflict", code: "deny_exceeds_privilege" } });

		const deny = await seedPermissionGrant(TARGET, "billing:manage_billing", "deny");
		expect(await runWithActor(actorFor(ADMIN), () => revokeGrant({ id: deny }))).toMatchObject({
			ok: false,
			error: { kind: "conflict", code: "restore_exceeds_privilege" },
		});
		expect(await grantExists(deny)).toBe(true);

		// CONTROL: the same deny, revoked by an actor who holds the permission.
		expect(await runWithActor(actorFor(BOSS), () => revokeGrant({ id: deny }))).toEqual({
			ok: true,
			data: { id: deny, state: "revoked" },
		});
	});

	it("only an owner may deny an owner or revoke an owner's grant", async () => {
		expect(
			await runWithActor(actorFor(ADMIN), () =>
				assignGrant({ principalType: "user", principalId: BOSS, effect: "deny", permissionKey: "project:deploy", resourceType: "org" }),
			),
		).toMatchObject({ ok: false, error: { kind: "conflict", code: "owner_target" } });

		const bossGrant = await seedPermissionGrant(BOSS, "project:deploy", "allow");
		expect(await runWithActor(actorFor(ADMIN), () => revokeGrant({ id: bossGrant }))).toMatchObject({
			ok: false,
			error: { kind: "conflict", code: "owner_target" },
		});
		expect(await grantExists(bossGrant)).toBe(true);

		// CONTROL: the admin's deny of a non-owner goes through.
		expect(
			await runWithActor(actorFor(ADMIN), () =>
				assignGrant({ principalType: "user", principalId: TARGET, effect: "deny", permissionKey: "project:deploy", resourceType: "org" }),
			),
		).toEqual({ ok: true, data: { assigned: true } });
	});

	it("nobody may deny member:manage_members to themselves, an owner included", async () => {
		expect(
			await runWithActor(actorFor(BOSS), () =>
				assignGrant({
					principalType: "user",
					principalId: BOSS,
					effect: "deny",
					permissionKey: "member:manage_members",
					resourceType: "org",
				}),
			),
		).toMatchObject({ ok: false, error: { kind: "conflict", code: "manager_lockout" } });

		// CONTROL: the owner may take it from an admin; an owner still holds it.
		expect(
			await runWithActor(actorFor(BOSS), () =>
				assignGrant({
					principalType: "user",
					principalId: ADMIN,
					effect: "deny",
					permissionKey: "member:manage_members",
					resourceType: "org",
				}),
			),
		).toEqual({ ok: true, data: { assigned: true } });
	});

	it("deleting or trimming a role that a deny uses is held to the ceiling on what it gives back", async () => {
		const roleId = await seedCustomRole(ORG, ["project:deploy", "billing:manage_billing"]);
		const deny = await seedRoleDeny(TARGET, roleId);

		expect(
			await runWithActor(actorFor(ADMIN), () => updateRole({ id: roleId, name: "Deployers", permissionKeys: ["project:deploy"] })),
		).toMatchObject({ ok: false, error: { kind: "conflict", code: "restore_exceeds_privilege" } });
		expect(await runWithActor(actorFor(ADMIN), () => deleteRole({ id: roleId }))).toMatchObject({
			ok: false,
			error: { kind: "conflict", code: "restore_exceeds_privilege" },
		});
		expect(await permKeysOf(roleId)).toEqual(["billing:manage_billing", "project:deploy"]);
		expect(await grantExists(deny)).toBe(true);

		// CONTROL: the owner, who holds every key, may trim the role and then delete it.
		expect(
			await runWithActor(actorFor(BOSS), () => updateRole({ id: roleId, name: "Deployers", permissionKeys: ["project:deploy"] })),
		).toEqual({ ok: true, data: { id: roleId } });
		expect(await permKeysOf(roleId)).toEqual(["project:deploy"]);
		expect(await runWithActor(actorFor(BOSS), () => deleteRole({ id: roleId }))).toEqual({
			ok: true,
			data: { id: roleId, state: "revoked" },
		});
		expect(await roleExists(roleId)).toBe(false);
	});

	it("the CLI role routes answer the same refusal, and never touch another org's role", async () => {
		const roleId = await seedCustomRole(ORG, ["project:deploy", "billing:manage_billing"]);
		await seedRoleDeny(TARGET, roleId);
		const refused = await deleteRoleCli(actorFor(ADMIN), roleId);
		expect(refused.status).toBe(403);
		expect(await refused.json()).toMatchObject({ reason: "restore_exceeds_privilege" });
		expect(await roleExists(roleId)).toBe(true);

		const foreign = await seedCustomRole(OTHER_ORG, ["org:view", "project:deploy"]);
		const put = await putRole(actorFor(OWNER), foreign, { name: "Deployers", permission_keys: ["org:view"] });
		expect(put.status).toBe(404);
		const del = await deleteRoleCli(actorFor(OWNER), foreign);
		expect(del.status).toBe(200);
		expect(await del.json()).toEqual({ ok: true, state: "revoked" });
		expect(await roleExists(foreign)).toBe(true);
		expect(await permKeysOf(foreign)).toEqual(["org:view", "project:deploy"]);
	});
});
