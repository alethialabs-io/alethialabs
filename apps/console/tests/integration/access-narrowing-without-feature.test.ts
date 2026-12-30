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
// The actors are injected through the real actor-context seam (runWithActor) with the feature OFF,
// and the org has no billing record, so in the enterprise edition the ee/ port would refuse too.
// Unique ids per run; cleaned up.

import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { assignGrant, revokeGrant } from "@/app/server/actions/grants";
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
		]);
		await db.insert(organization).values([
			{ id: ORG, name: `narrow-${ORG.slice(0, 8)}` },
			{ id: OTHER_ORG, name: `narrow-other-${OTHER_ORG.slice(0, 8)}` },
		]);
		await db.insert(member).values([
			{ organizationId: ORG, userId: OWNER, role: "viewer" },
			{ organizationId: ORG, userId: VIEWER, role: "viewer" },
			{ organizationId: ORG, userId: TARGET, role: "viewer" },
			{ organizationId: OTHER_ORG, userId: TARGET, role: "viewer" },
		]);
	});

	beforeEach(async () => {
		await seedRoleGrant(OWNER, BUILTIN_ROLE_IDS.owner);
		await seedRoleGrant(VIEWER, BUILTIN_ROLE_IDS.viewer);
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
		await db.delete(user).where(inArray(user.id, [OWNER, VIEWER, TARGET]));
	});

	it("an owner REVOKES a grant the org made while it had the feature", async () => {
		const id = await seedRoleGrant(TARGET, BUILTIN_ROLE_IDS.operator);
		expect(await runWithActor(actorFor(OWNER), () => revokeGrant({ id }))).toEqual({ ok: true, data: { id } });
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
		const id = await seedRoleGrant(TARGET, BUILTIN_ROLE_IDS.operator);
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
			data: { id: foreign },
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
			data: { id: roleId },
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
});
