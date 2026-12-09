// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (EDN-E6 × EDN-E7, #8654): SCIM group changes drive the group-mapping reconcile, end to
// end, in the ENTERPRISE edition against real Postgres.
//
// Neither half proves this alone. E7's SCIM plugin, after a committed Group write, asks core's
// identity group port to reconcile the people the group held before and holds now
// (ee/src/scim/plugin.ts); E6's reconcile behind that port reads `scim_group_member` only while the
// organization's `group_source` is `scim` (ee/src/group-mapping/reconcile.ts). Here the request goes
// through the enterprise module's own SCIM plugins (./scim-harness), the mappings are written by the
// real server actions as an admin, and nothing calls the port by hand until the last case — so a
// team roster or a role that moves below moved because the SCIM PATCH moved it.
//
// The issue's done-when, one case each:
//   * a SCIM PATCH to a group linked to a team changes that team's membership and the member role;
//   * with `group_source = 'scim'` claim groups are ignored (and, as the control that keeps that
//     assertion from passing vacuously, the same claim mapping does apply under `sso_claim`).
//
// The seat reconciliation is the one stub (`lib/billing/seats` is a Stripe call).

import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
	const keys = ["ALETHIA_EDITION", "ALETHIA_LICENSE_ACTIVE", "SCIM_CREDENTIAL_HASH_SECRET"] as const;
	const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
	// Before ANY import: the edition and its plugins are decided on the first read of lib/enterprise.
	process.env.ALETHIA_EDITION = "enterprise";
	process.env.ALETHIA_LICENSE_ACTIVE = "true";
	process.env.SCIM_CREDENTIAL_HASH_SECRET = "it-scim-credential-hash-secret-0123456789abcdef";
	return { keys, previous };
});

vi.mock("@/lib/billing/seats", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/billing/seats")>()),
	syncOrgSeats: async (): Promise<void> => undefined,
}));

import { createRoleMapping, linkTeamToGroup } from "@/app/server/actions/sso-group-mapping";
import { runWithActor } from "@/lib/authz/actor-context";
import { BUILTIN_ROLE_IDS } from "@/lib/authz/registry";
import { seedAuthz } from "@/lib/authz/seed";
import type { Actor, Entitlements } from "@/lib/authz/types";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";
import { getServiceDb } from "@/lib/db";
import {
	grants,
	idpClaimGroup,
	idpClaimGroupMember,
	idpGroupMapping,
	idpManagedMemberRole,
	member,
	organizationBilling,
	orgSignInPolicy,
	scimUser,
	ssoProvider,
	team,
	teamMember,
} from "@/lib/db/schema";
import { editionState, getIdentityGroupsPort } from "@/lib/enterprise";
import { describeIfDb } from "./db";
import {
	createConnection,
	field,
	json,
	removeScimFixture,
	SCIM_PATCH_SCHEMA,
	SCIM_USER_SCHEMA,
	type ScimFixture,
	type ScimTestAuth,
	scimRequest,
	scimTestAuth,
	seedScimFixture,
} from "./scim-harness";

const SCIM_GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";

// At FILE level, so the variables are restored even when the suite below is skipped.
afterAll(() => {
	for (const key of h.keys) {
		const value = h.previous[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

const db = () => getServiceDb();
const TEAM = randomUUID();
const ENTITLEMENTS: Entitlements = { ...COMMUNITY_ENTITLEMENTS, teams: true, sso: true, groupMapping: true };

let fx: ScimFixture;
let auth: ScimTestAuth;
let token: string;
let admin: Actor;

/** A person provisioned over SCIM: their SCIM User id and Alethia user id. */
interface Provisioned {
	scimId: string;
	userId: string;
}
let alice: Provisioned;
let bob: Provisioned;
let groupId = "";

/** One SCIM request with the connection's credential. */
const call = (method: "POST" | "PATCH" | "DELETE", path: string, body?: unknown) =>
	scimRequest(auth, token, method, path, body);

/** Creates a SCIM User in the fixture's verified domain and answers both of its ids. */
async function provision(local: string): Promise<Provisioned> {
	const userName = `${local}@${fx.domain}`;
	const response = await call("POST", "/Users", { schemas: [SCIM_USER_SCHEMA], userName, active: true });
	const created = await json(response);
	if (response.status !== 201) throw new Error(`POST /Users answered ${response.status}: ${JSON.stringify(created)}`);
	const scimId = field(created, "id");
	const [row] = await db().select({ userId: scimUser.userId }).from(scimUser).where(eq(scimUser.id, scimId));
	if (!row) throw new Error("the plugin answered 201 and stored no scim_user row");
	return { scimId, userId: row.userId };
}

/** A PATCH of the SCIM Group, as an identity provider sends a membership change. */
async function patchGroup(operations: unknown[]): Promise<void> {
	const response = await call("PATCH", `/Groups/${groupId}`, { schemas: [SCIM_PATCH_SCHEMA], Operations: operations });
	if (response.status >= 300) throw new Error(`PATCH /Groups answered ${response.status}: ${JSON.stringify(await json(response))}`);
}

/** One member's stored role in the fixture's organization. */
async function roleOf(userId: string): Promise<string | undefined> {
	const [row] = await db()
		.select({ role: member.role })
		.from(member)
		.where(and(eq(member.organizationId, fx.orgId), eq(member.userId, userId)));
	return row?.role;
}

/** The provenance row of one member, or undefined. */
async function managedRow(userId: string) {
	const [row] = await db()
		.select({ roleBefore: idpManagedMemberRole.role_before, appliedRole: idpManagedMemberRole.applied_role })
		.from(idpManagedMemberRole)
		.where(and(eq(idpManagedMemberRole.org_id, fx.orgId), eq(idpManagedMemberRole.user_id, userId)));
	return row;
}

/** The linked team's roster, as user ids, sorted. */
async function roster(): Promise<string[]> {
	const rows = await db().select({ userId: teamMember.userId }).from(teamMember).where(eq(teamMember.teamId, TEAM));
	return rows.map((r) => r.userId).sort();
}

/** Sets the organization's group source, as the settings action stores it. */
async function setGroupSource(source: "scim" | "sso_claim"): Promise<void> {
	await db().update(orgSignInPolicy).set({ group_source: source }).where(eq(orgSignInPolicy.org_id, fx.orgId));
}

/** The identity group port the enterprise module registered. */
function port() {
	const p = getIdentityGroupsPort();
	if (!p) throw new Error("the enterprise module registered no identity group port");
	return p;
}

describeIfDb("SCIM group changes drive the group-mapping reconcile (enterprise edition)", () => {
	beforeAll(async () => {
		const edition = editionState();
		if (edition.kind !== "enterprise") throw new Error(`expected the enterprise edition, got ${edition.kind}`);
		await seedAuthz();
		fx = await seedScimFixture("idp-gs-scim");
		auth = scimTestAuth();
		({ token } = await createConnection(auth, fx.orgId, fx.ownerId));

		// The organization's own plan grants groupMapping, and its groups come from SCIM.
		await db().insert(organizationBilling).values({ organizationId: fx.orgId, plan: "enterprise", status: "active" });
		await db().insert(orgSignInPolicy).values({ org_id: fx.orgId, group_source: "scim" });
		// The owner acts as the admin: the actions' `member:manage_members` comes from this grant.
		await db().insert(grants).values({
			org_id: fx.orgId,
			principal_type: "user",
			principal_id: fx.ownerId,
			effect: "allow",
			role_id: BUILTIN_ROLE_IDS.admin,
			resource_type: "org",
			resource_id: null,
		});
		admin = { credential: "session", userId: fx.ownerId, orgId: fx.orgId, entitlements: ENTITLEMENTS };
		await db().insert(team).values({ id: TEAM, name: `it-gs-scim-${fx.run}`, organizationId: fx.orgId, memberCount: 0 });

		alice = await provision("alice");
		bob = await provision("bob");
		const created = await call("POST", "/Groups", { schemas: [SCIM_GROUP_SCHEMA], displayName: `Engineering ${fx.run}` });
		if (created.status !== 201) throw new Error(`POST /Groups answered ${created.status}: ${JSON.stringify(await json(created))}`);
		groupId = field(await json(created), "id");

		// The group is empty, so linking the empty team removes nobody and adds nobody.
		const source = { kind: "scim" as const, scimGroupId: groupId };
		const linked = await runWithActor(admin, () => linkTeamToGroup({ teamId: TEAM, source, confirmRemovals: [] }));
		if (!linked.ok) throw new Error(`linkTeamToGroup refused: ${JSON.stringify(linked.error)}`);
		const role = await runWithActor(admin, () => createRoleMapping({ source, role: "admin" }));
		if (!role.ok) throw new Error(`createRoleMapping refused: ${JSON.stringify(role.error)}`);
	});

	afterAll(async () => {
		if (!fx) return;
		// The mappings first: a team link RESTRICTs the team, and a claim mapping its claim group.
		await db().delete(idpGroupMapping).where(eq(idpGroupMapping.org_id, fx.orgId));
		await db().delete(idpClaimGroup).where(eq(idpClaimGroup.org_id, fx.orgId));
		await db().delete(team).where(eq(team.organizationId, fx.orgId));
		await db().delete(idpManagedMemberRole).where(eq(idpManagedMemberRole.org_id, fx.orgId));
		await removeScimFixture(fx);
	});

	it("starts with SCIM members who hold neither the team nor the mapped role", async () => {
		expect(await roster()).toEqual([]);
		expect(await roleOf(alice.userId)).toBe("member");
		expect(await roleOf(bob.userId)).toBe("member");
	});

	it("a SCIM PATCH adding a member puts them on the linked team and gives them the mapped role", async () => {
		await patchGroup([{ op: "add", path: "members", value: [{ value: alice.scimId }] }]);

		expect(await roster()).toEqual([alice.userId]);
		expect(await roleOf(alice.userId)).toBe("admin");
		expect(await managedRow(alice.userId)).toEqual({ roleBefore: "member", appliedRole: "admin" });
		// Nobody the PATCH did not name is changed, and never the owner.
		expect(await roleOf(bob.userId)).toBe("member");
		expect(await roleOf(fx.ownerId)).toBe("owner");
	});

	it("a SCIM PATCH swapping members moves the team and the role from one person to the other", async () => {
		await patchGroup([
			{ op: "remove", path: `members[value eq "${alice.scimId}"]` },
			{ op: "add", path: "members", value: [{ value: bob.scimId }] },
		]);

		expect(await roster()).toEqual([bob.userId]);
		expect(await roleOf(bob.userId)).toBe("admin");
		// Leaving the group restores the role the person held before the mapping applied.
		expect(await roleOf(alice.userId)).toBe("member");
		expect(await managedRow(alice.userId)).toBeUndefined();
	});

	it("with group_source = 'scim' a claim group is ignored; under 'sso_claim' the same mapping applies", async () => {
		const [provider] = await db()
			.select({ id: ssoProvider.id })
			.from(ssoProvider)
			.where(eq(ssoProvider.organizationId, fx.orgId));
		if (!provider) throw new Error("the fixture seeded no SSO provider");
		const claimGroupId = randomUUID();
		await db().insert(idpClaimGroup).values({
			id: claimGroupId,
			org_id: fx.orgId,
			sso_provider_id: provider.id,
			claim_value: `Admins-${fx.run}`,
			label: "Admins",
		});
		// As alice's latest SSO sign-in would leave it: she is in the claim group.
		await db().insert(idpClaimGroupMember).values({ group_id: claimGroupId, user_id: alice.userId, org_id: fx.orgId });
		const mapped = await runWithActor(admin, () =>
			createRoleMapping({ source: { kind: "claim", claimGroupId }, role: "admin" }),
		);
		if (!mapped.ok) throw new Error(`createRoleMapping refused: ${JSON.stringify(mapped.error)}`);

		// The action reconciled every member; a SCIM push for alice reconciles her again. Neither
		// reads the claim group while the source is SCIM.
		expect(await roleOf(alice.userId)).toBe("member");
		const pushed = await call("PATCH", `/Users/${alice.scimId}`, {
			schemas: [SCIM_PATCH_SCHEMA],
			Operations: [{ op: "replace", path: "displayName", value: "Alice" }],
		});
		expect(pushed.status).toBeLessThan(300);
		expect(await roleOf(alice.userId)).toBe("member");
		expect(await managedRow(alice.userId)).toBeUndefined();
		expect(await roster()).toEqual([bob.userId]);

		// The control: the very same mapping applies once the source is the SSO claim.
		await setGroupSource("sso_claim");
		await port().reconcileGroups({ organizationId: fx.orgId, userId: alice.userId });
		expect(await roleOf(alice.userId)).toBe("admin");

		await setGroupSource("scim");
		await port().reconcileGroups({ organizationId: fx.orgId, userId: alice.userId });
		expect(await roleOf(alice.userId)).toBe("member");
		expect(await managedRow(alice.userId)).toBeUndefined();
	});
});
