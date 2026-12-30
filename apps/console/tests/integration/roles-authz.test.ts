// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the custom-role SERVER ACTIONS (app/server/actions/roles.ts) gated by the REAL
// authorization stack — real authorizeQuiet() → real getPdp() (community PostgresRbacPDP) → real
// grants/role/role_permission in Postgres. The mocked unit suite (tests/actions/roles.test.ts) stubs
// @/lib/authz/guard, so it can only prove the gate is CALLED; it cannot prove the PDP itself denies a
// member. This proves the P1 escalation fix non-vacuously: an operator actor (holds a built-in role
// but NOT member:manage_members) is DENIED create/update/deleteRole and CANNOT rewrite or destroy the
// org's roles — nor self-grant every permission by rewriting a role's key set — while an owner is
// allowed, with the target role's permission rows UNCHANGED on the denied path.
//
// The actor is injected via the real actor-context seam (runWithActor), the same seam the MCP route
// uses, so the actions run unchanged under the test identity. Unique ids per run; cleaned up.
//
// Creating a role and a rewrite that adds a permission or renames it are performed by the ee/
// custom roles port (#8027), which decides the `customRoles` entitlement itself, from the org's
// billing record. So the org is seeded on an active Enterprise plan, and the suite runs in both
// editions CI gives it: in the enterprise edition the real port writes; in the community edition
// there is no port, and each of those writes answers the upsell with the role unchanged. Deleting a
// role only narrows access and is core's in both (lib/authz/custom-role-store.ts; the org without
// the feature is tests/integration/access-narrowing-without-feature.test.ts). The PDP's denials come
// first, so they read the same in both.

import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import {
	createRole,
	deleteRole,
	updateRole,
} from "@/app/server/actions/roles";
import { runWithActor } from "@/lib/authz/actor-context";
import { BUILTIN_ROLE_IDS } from "@/lib/authz/registry";
import { seedAuthz } from "@/lib/authz/seed";
import type { Actor, Entitlements } from "@/lib/authz/types";
import { ForbiddenError } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import {
	authzActivityLog,
	grants,
	member,
	organization,
	organizationBilling,
	role,
	rolePermission,
	user,
} from "@/lib/db/schema";
import { editionState } from "@/lib/enterprise";
import { describeIfDb, purgeAuthzActivityLog } from "./db";

// Stable per-run fixture ids (unique → never collide with other rows / parallel runs).
const ORG = randomUUID();
const OWNER = randomUUID(); // holds the owner role org-wide (member:manage_members ✓)
const OPERATOR = randomUUID(); // holds the operator role org-wide (manage_members ✗, member:view ✗)
const ADMIN = randomUUID(); // holds the admin role org-wide (manage_members ✓, but NOT billing:*)

// customRoles=true so the ENTITLEMENT gate always passes → whatever denial we observe is the PDP
// (member:manage_members), which is precisely the escalation vector under test.
const ENTITLEMENTS: Entitlements = {
	organizations: true,
	teams: true,
	sso: true,
	customRoles: true,
	activityExport: true,
	alerting: true,
	advancedAlerting: true,
	byoRunners: true,
	managedPools: true,
	agentPolicy: true,
	enforcedSso: true,
	scim: true,
	groupMapping: true,
	auditStream: true,
	sessionPolicy: true,
	requireSecondFactor: true,
	quotas: {
		maxConcurrentJobs: null,
		priorityLevel: 30,
		includedRunnerMinutes: 0,
		activityRetentionDays: 365,
	},
};

/** Builds an injected actor bound to the test org with the Enterprise entitlement. */
function actorFor(userId: string): Actor {
	return { credential: "session", userId, orgId: ORG, entitlements: ENTITLEMENTS };
}

/** Whether this run loaded the enterprise edition, whose port performs the writes. */
function authoringInstalled(): boolean {
	return editionState().kind === "enterprise";
}

/**
 * What a `manage_members` holder's write within its ceiling answers: done where the port is
 * loaded, the upsell where it is not.
 */
function allowedOutcome() {
	return authoringInstalled() ? { ok: true } : { ok: false, error: { kind: "entitlement", feature: "customRoles" } };
}

/** What a write over the author's ceiling answers: forbidden where the port runs, else the upsell. */
function overCeilingOutcome() {
	return authoringInstalled()
		? { ok: false, error: { kind: "forbidden" } }
		: { ok: false, error: { kind: "entitlement", feature: "customRoles" } };
}

/** Seeds one org-wide role grant (principal → built-in role, resource_id NULL = org-wide). */
async function seedRoleGrant(principalId: string, roleId: string): Promise<void> {
	await getServiceDb().insert(grants).values({
		org_id: ORG,
		principal_type: "user",
		principal_id: principalId,
		effect: "allow",
		role_id: roleId,
		resource_type: "org",
		resource_id: null,
	});
}

/** The permission keys currently attached to a role, sorted for stable comparison. */
async function permKeysOf(roleId: string): Promise<string[]> {
	const rows = await getServiceDb()
		.select({ key: rolePermission.permission_key })
		.from(rolePermission)
		.where(eq(rolePermission.role_id, roleId));
	return rows.map((r) => r.key).sort();
}

/** True when a role row with this id still exists in the org. */
async function roleExists(roleId: string): Promise<boolean> {
	const rows = await getServiceDb()
		.select({ id: role.id })
		.from(role)
		.where(and(eq(role.id, roleId), eq(role.organization_id, ORG)))
		.limit(1);
	return rows.length === 1;
}

describeIfDb("custom-role server actions — real PDP gate (P1 escalation fix)", () => {
	// A custom role seeded fresh per test (afterEach wipes it) with a known permission set.
	let customRoleId: string;

	beforeAll(async () => {
		const db = getServiceDb();
		await seedAuthz(); // global permission/role/role_permission catalog so grants resolve
		await db.insert(user).values([
			{ id: OWNER, email: `it-roles-owner-${OWNER}@example.test` },
			{ id: OPERATOR, email: `it-roles-operator-${OPERATOR}@example.test` },
			{ id: ADMIN, email: `it-roles-admin-${ADMIN}@example.test` },
		]);
		await db.insert(organization).values({ id: ORG, name: `roles-${ORG.slice(0, 8)}` });
		// The port decides `customRoles` from the org's own plan, not from the injected actor.
		await db.insert(organizationBilling).values({ organizationId: ORG, plan: "enterprise", status: "active" });
		// Both PDPs grant nothing in a non-personal org to an actor who is not an ACTIVE member of
		// it (#5472), so every actor here is a member, as they are in production.
		await db.insert(member).values([
			{ organizationId: ORG, userId: OWNER, role: "viewer" },
			{ organizationId: ORG, userId: OPERATOR, role: "viewer" },
			{ organizationId: ORG, userId: ADMIN, role: "viewer" },
		]);
	});

	beforeEach(async () => {
		const db = getServiceDb();
		// Membership grants (re-seeded each test since afterEach wipes org grants).
		await seedRoleGrant(OWNER, BUILTIN_ROLE_IDS.owner);
		await seedRoleGrant(OPERATOR, BUILTIN_ROLE_IDS.operator);
		await seedRoleGrant(ADMIN, BUILTIN_ROLE_IDS.admin);
		// A custom (non-built-in) role with a known key set.
		customRoleId = randomUUID();
		await db
			.insert(role)
			.values({ id: customRoleId, organization_id: ORG, name: "Auditor", is_builtin: false });
		await db
			.insert(rolePermission)
			.values([
				{ role_id: customRoleId, permission_key: "org:view" },
				{ role_id: customRoleId, permission_key: "project:view" },
			]);
	});

	afterEach(async () => {
		const db = getServiceDb();
		await db.delete(grants).where(eq(grants.org_id, ORG));
		// role_permission cascades from role; delete any custom roles left in the org.
		await db.delete(role).where(and(eq(role.organization_id, ORG), eq(role.is_builtin, false)));
	});

	afterAll(async () => {
		const db = getServiceDb();
		await db.delete(grants).where(eq(grants.org_id, ORG));
		await db.delete(role).where(eq(role.organization_id, ORG));
		await purgeAuthzActivityLog(eq(authzActivityLog.org_id, ORG));
		await db.delete(organizationBilling).where(eq(organizationBilling.organizationId, ORG));
		await db.delete(organization).where(eq(organization.id, ORG));
		await db.delete(user).where(inArray(user.id, [OWNER, OPERATOR, ADMIN]));
	});

	// The privilege-ceiling half (grill finding on the W1 grants fix): an ADMIN holds
	// member:manage_members (so it passes requireCustomRoles) but NOT billing:*. Without a
	// ceiling on the role's key set, the admin escalates to owner-equivalent by rewriting a
	// role to include a billing permission — the exact 3-call exploit createRole([]) →
	// assignGrant(self) → updateRole([billing]). These lock the ceiling on BOTH create + update.
	it("DENIES an admin rewriting a role to add a permission it lacks (billing) — the escalation exploit", async () => {
		expect(await runWithActor(actorFor(ADMIN), () =>
				updateRole({ id: customRoleId, name: "Escalate", permissionKeys: ["org:view", "billing:manage_billing"] }),
			)).toMatchObject(overCeilingOutcome());
		// The role's keys are UNCHANGED — no billing leaked in.
		expect(await permKeysOf(customRoleId)).toEqual(["org:view", "project:view"]);
	});

	it("DENIES an admin CREATING a role with a permission it lacks (billing)", async () => {
		expect(await runWithActor(actorFor(ADMIN), () => createRole({ name: "Escalate", permissionKeys: ["billing:manage_billing"] }))).toMatchObject(overCeilingOutcome());
		const rows = await getServiceDb()
			.select({ id: role.id })
			.from(role)
			.where(and(eq(role.organization_id, ORG), eq(role.is_builtin, false)));
		expect(rows).toHaveLength(1);
	});

	it("ALLOWS an admin to rewrite a role within its own ceiling (no billing)", async () => {
		expect(await runWithActor(actorFor(ADMIN), () =>
			updateRole({ id: customRoleId, name: "Auditor+", permissionKeys: ["project:view", "runner:view"] }),
		)).toMatchObject(allowedOutcome());
		expect(await permKeysOf(customRoleId)).toEqual(
			authoringInstalled() ? ["project:view", "runner:view"] : ["org:view", "project:view"],
		);
	});

	it("ALLOWS an owner to rewrite a role to include billing (holds * → within ceiling)", async () => {
		expect(await runWithActor(actorFor(OWNER), () =>
			updateRole({ id: customRoleId, name: "OwnerEdit", permissionKeys: ["billing:manage_billing"] }),
		)).toMatchObject(allowedOutcome());
		expect(await permKeysOf(customRoleId)).toEqual(
			authoringInstalled() ? ["billing:manage_billing"] : ["org:view", "project:view"],
		);
	});

	it("ALLOWS an owner to create a role, stored in the org with its known keys", async () => {
		const result = await runWithActor(actorFor(OWNER), () =>
			createRole({ name: "Readers", description: "  reads  ", permissionKeys: ["org:view", "org:view", "bogus:nope"] }),
		);
		expect(result).toMatchObject(allowedOutcome());
		if (!result.ok) return;
		expect(result.data).toMatchObject({ name: "Readers", description: "reads", permissionKeys: ["org:view"] });
		expect(await permKeysOf(result.data.id)).toEqual(["org:view"]);
		expect(await roleExists(result.data.id)).toBe(true);
	});

	it("DENIES an operator rewriting a role's permission set — throws, keys UNCHANGED", async () => {
		expect(await runWithActor(actorFor(OPERATOR), () =>
				// The escalation: rewrite the role to hold EVERY permission.
				updateRole({ id: customRoleId, name: "Pwned", permissionKeys: ["org:view", "org:manage_billing", "member:manage_members"] }),
			)).toMatchObject({ ok: false, error: { kind: "forbidden" } });

		// The role's permissions must be exactly what we seeded — no escalation landed.
		expect(await permKeysOf(customRoleId)).toEqual(["org:view", "project:view"]);
	});

	it("DENIES an operator deleting a role — throws, the role survives", async () => {
		expect(await runWithActor(actorFor(OPERATOR), () => deleteRole({ id: customRoleId }))).toMatchObject({ ok: false, error: { kind: "forbidden" } });
		expect(await roleExists(customRoleId)).toBe(true);
	});

	it("DENIES an operator creating a role — throws, no role added", async () => {
		expect(await runWithActor(actorFor(OPERATOR), () => createRole({ name: "Sneaky", permissionKeys: ["org:view"] }))).toMatchObject({ ok: false, error: { kind: "forbidden" } });
		// Only the seeded custom role exists in the org.
		const rows = await getServiceDb()
			.select({ id: role.id })
			.from(role)
			.where(and(eq(role.organization_id, ORG), eq(role.is_builtin, false)));
		expect(rows).toHaveLength(1);
	});

	it("ALLOWS an owner to rewrite a role's permissions", async () => {
		expect(await runWithActor(actorFor(OWNER), () =>
			updateRole({ id: customRoleId, name: "Renamed", permissionKeys: ["runner:view"] }),
		)).toMatchObject(allowedOutcome());
		expect(await permKeysOf(customRoleId)).toEqual(
			authoringInstalled() ? ["runner:view"] : ["org:view", "project:view"],
		);
	});

	it("ALLOWS an owner to delete a role, in either edition: a delete only narrows access and is core's", async () => {
		expect(await runWithActor(actorFor(OWNER), () => deleteRole({ id: customRoleId }))).toMatchObject({ ok: true });
		expect(await roleExists(customRoleId)).toBe(false);
	});

	it("answers not-found for a role of another org, and leaves it alone", async () => {
		const elsewhere = randomUUID();
		await getServiceDb()
			.insert(role)
			.values({ id: elsewhere, organization_id: randomUUID(), name: "Not this org's", is_builtin: false });
		try {
			const result = await runWithActor(actorFor(OWNER), () =>
				updateRole({ id: elsewhere, name: "Taken", permissionKeys: ["org:view"] }),
			);
			// Core looks the role up before classifying the rewrite, so this is not-found in either edition.
			expect(result).toMatchObject({ ok: false, error: { kind: "not-found" } });
			await runWithActor(actorFor(OWNER), () => deleteRole({ id: elsewhere }));
			const rows = await getServiceDb().select({ name: role.name }).from(role).where(eq(role.id, elsewhere));
			expect(rows).toEqual([{ name: "Not this org's" }]);
		} finally {
			await getServiceDb().delete(role).where(eq(role.id, elsewhere));
		}
	});
});
