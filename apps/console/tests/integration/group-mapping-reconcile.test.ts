// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (EDN-E6, #6895): identity-provider group mapping in the ENTERPRISE edition, against
// real Postgres — the enterprise module's reconcile reached through core's identity group port, the
// server actions run as an admin through the real actor seam, and the team roster's hand-edit path.
//
// The issue's done-when, one case each:
//   * an unmapped group grants nothing;
//   * removing a mapping removes its access and restores `role_before`;
//   * a hand change is reverted at the next reconcile;
//   * an owner is never touched;
//   * a hand edit of a linked team is refused;
//   * the sweep re-applies drift.
//
// The claim rows (`idp_claim_group_member`) are written directly, as the SSO sign-in's claim capture
// leaves them; the capture itself is ee/src/group-mapping/group-mapping.test.ts. The seat
// reconciliation is the one stub (a Stripe call); every grant, roster and role write is real.
//
// REQUIRES `ee/dist/index.js` (`pnpm -F @alethia/ee build`), as sso-provisioning.test.ts does: with
// `ALETHIA_EDITION=enterprise` a missing module makes the load fail, and `beforeAll` asserts the
// edition, so this file goes red rather than skipping into a community answer.

import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
	const previousEdition = process.env.ALETHIA_EDITION;
	// Before ANY import: the edition is decided on the first read of `lib/enterprise`.
	process.env.ALETHIA_EDITION = "enterprise";
	return { previousEdition };
});

vi.mock("@/lib/billing/seats", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/billing/seats")>()),
	syncOrgSeats: async (): Promise<void> => undefined,
}));

import {
	createRoleMapping,
	deleteGroupMapping,
	linkTeamToGroup,
} from "@/app/server/actions/sso-group-mapping";
import { runWithActor } from "@/lib/authz/actor-context";
import { BUILTIN_ROLE_IDS } from "@/lib/authz/registry";
import { seedAuthz } from "@/lib/authz/seed";
import {
	addTeamMembership,
	removeTeamMembership,
	teamManagedByIdpRefusal,
	teamMembershipKey,
} from "@/lib/authz/team-membership";
import type { Actor, Entitlements } from "@/lib/authz/types";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";
import { getServiceDb } from "@/lib/db";
import {
	authzActivityLog,
	grants,
	idpClaimGroup,
	idpClaimGroupMember,
	idpGroupMapping,
	idpManagedMemberRole,
	member,
	organization,
	organizationBilling,
	orgSignInPolicy,
	ssoProvider,
	team,
	teamMember,
	user,
} from "@/lib/db/schema";
import { editionState, getIdentityGroupsPort, startEnterpriseWorkers } from "@/lib/enterprise";
import { computeLinkTeamPreview } from "@/lib/rpc/procedures/sso-group-mapping";
import { describeIfDb, purgeAuthzActivityLog } from "./db";

// At FILE level, so the edition is restored even when the suite below is skipped.
afterAll(() => {
	if (h.previousEdition === undefined) delete process.env.ALETHIA_EDITION;
	else process.env.ALETHIA_EDITION = h.previousEdition;
});

const RUN = randomUUID().slice(0, 8);
const ORG = randomUUID();
const PROVIDER = randomUUID();
const GROUP = randomUUID(); // claim group "Eng-<run>": mapped in the cases below
const UNMAPPED_GROUP = randomUUID(); // claim group nobody maps
const TEAM = randomUUID();

const U = {
	admin: randomUUID(), // acts; role admin
	owner: randomUUID(), // in GROUP and on TEAM; role owner — never touched
	inGroup: randomUUID(), // in GROUP; role member
	unmapped: randomUUID(), // in UNMAPPED_GROUP only; role member
	onTeam: randomUUID(), // on TEAM before it is linked, not in GROUP; role member
	outsider: randomUUID(), // in no group; role member
};
const ALL_USERS = Object.values(U);

const ENTITLEMENTS: Entitlements = { ...COMMUNITY_ENTITLEMENTS, teams: true, sso: true, groupMapping: true };
const ADMIN: Actor = { credential: "session", userId: U.admin, orgId: ORG, entitlements: ENTITLEMENTS };

const db = () => getServiceDb();

/** The identity group port the enterprise module registered. */
function port() {
	const p = getIdentityGroupsPort();
	if (!p) throw new Error("the enterprise module registered no identity group port");
	return p;
}

/** One member's stored role in the org. */
async function roleOf(userId: string): Promise<string | undefined> {
	const [row] = await db()
		.select({ role: member.role })
		.from(member)
		.where(and(eq(member.organizationId, ORG), eq(member.userId, userId)));
	return row?.role;
}

/** The provenance row of one member, or undefined. */
async function managedRow(userId: string) {
	const [row] = await db()
		.select({ roleBefore: idpManagedMemberRole.role_before, appliedRole: idpManagedMemberRole.applied_role })
		.from(idpManagedMemberRole)
		.where(and(eq(idpManagedMemberRole.org_id, ORG), eq(idpManagedMemberRole.user_id, userId)));
	return row;
}

/** The team's roster, as user ids, sorted. */
async function roster(): Promise<string[]> {
	const rows = await db().select({ userId: teamMember.userId }).from(teamMember).where(eq(teamMember.teamId, TEAM));
	return rows.map((r) => r.userId).sort();
}

/** A person's hand change of a member's role, written as the members page writes the row. */
async function handSetRole(userId: string, role: string): Promise<void> {
	await db().update(member).set({ role }).where(and(eq(member.organizationId, ORG), eq(member.userId, userId)));
}

describeIfDb("identity-provider group mapping (enterprise edition)", () => {
	beforeAll(async () => {
		const edition = editionState();
		if (edition.kind !== "enterprise") throw new Error(`expected the enterprise edition, got ${edition.kind}`);
		await seedAuthz();

		await db()
			.insert(user)
			.values(ALL_USERS.map((id) => ({ id, email: `it-gm-${id}@example.test` })));
		await db().insert(organization).values({ id: ORG, name: `it-gm-${RUN}` });
		// The organization's own plan grants groupMapping: no instance licence is installed here.
		await db().insert(organizationBilling).values({ organizationId: ORG, plan: "enterprise", status: "active" });
		await db().insert(orgSignInPolicy).values({ org_id: ORG, group_source: "sso_claim" });
		await db().insert(member).values([
			{ organizationId: ORG, userId: U.admin, role: "admin" },
			{ organizationId: ORG, userId: U.owner, role: "owner" },
			{ organizationId: ORG, userId: U.inGroup, role: "member" },
			{ organizationId: ORG, userId: U.unmapped, role: "member" },
			{ organizationId: ORG, userId: U.onTeam, role: "member" },
			{ organizationId: ORG, userId: U.outsider, role: "member" },
		]);
		// The acting admin's org-wide grant: the actions' `member:manage_members` comes from it.
		await db().insert(grants).values({
			org_id: ORG,
			principal_type: "user",
			principal_id: U.admin,
			effect: "allow",
			role_id: BUILTIN_ROLE_IDS.admin,
			resource_type: "org",
			resource_id: null,
		});
		await db().insert(ssoProvider).values({
			id: PROVIDER,
			issuer: "https://idp.example.test",
			domain: `${RUN}.example.test`,
			providerId: `it-gm-${RUN}`,
			userId: U.admin,
			organizationId: ORG,
			domainVerified: true,
		});
		await db().insert(idpClaimGroup).values([
			{ id: GROUP, org_id: ORG, sso_provider_id: PROVIDER, claim_value: `Eng-${RUN}`, label: "Engineering" },
			{ id: UNMAPPED_GROUP, org_id: ORG, sso_provider_id: PROVIDER, claim_value: `Ops-${RUN}`, label: "Ops" },
		]);
		// As the latest SSO sign-ins left them.
		await db().insert(idpClaimGroupMember).values([
			{ group_id: GROUP, user_id: U.inGroup, org_id: ORG },
			{ group_id: GROUP, user_id: U.owner, org_id: ORG },
			{ group_id: UNMAPPED_GROUP, user_id: U.unmapped, org_id: ORG },
		]);
		await db().insert(team).values({ id: TEAM, name: `it-gm-${RUN}`, organizationId: ORG, memberCount: 2 });
		await db().insert(teamMember).values([
			{ teamId: TEAM, userId: U.onTeam, membershipKey: teamMembershipKey(TEAM, U.onTeam) },
			{ teamId: TEAM, userId: U.owner, membershipKey: teamMembershipKey(TEAM, U.owner) },
		]);
	});

	afterAll(async () => {
		await db().delete(idpGroupMapping).where(eq(idpGroupMapping.org_id, ORG));
		await db().delete(idpManagedMemberRole).where(eq(idpManagedMemberRole.org_id, ORG));
		await db().delete(idpClaimGroup).where(eq(idpClaimGroup.org_id, ORG));
		await db().delete(team).where(eq(team.organizationId, ORG));
		await db().delete(grants).where(eq(grants.org_id, ORG));
		await purgeAuthzActivityLog(eq(authzActivityLog.org_id, ORG));
		await db().delete(member).where(eq(member.organizationId, ORG));
		await db().delete(ssoProvider).where(eq(ssoProvider.organizationId, ORG));
		await db().delete(organization).where(eq(organization.id, ORG));
		await db().delete(user).where(inArray(user.id, ALL_USERS));
	});

	it("an unmapped group grants nothing", async () => {
		const result = await port().reconcileGroups({ organizationId: ORG, userId: U.unmapped });
		expect(result).toEqual({ ok: true, value: { teamsAdded: [], teamsRemoved: [], roleSet: null } });
		expect(await roleOf(U.unmapped)).toBe("member");
		expect(await managedRow(U.unmapped)).toBeUndefined();
		expect(await roster()).not.toContain(U.unmapped);
	});

	it("a role mapping gives its group the role, a hand change is reverted, and removing it restores role_before", async () => {
		const created = await runWithActor(ADMIN, () =>
			createRoleMapping({ source: { kind: "claim", claimGroupId: GROUP }, role: "admin" }),
		);
		if (!created.ok) throw new Error(`createRoleMapping refused: ${JSON.stringify(created.error)}`);

		expect(await roleOf(U.inGroup)).toBe("admin");
		expect(await managedRow(U.inGroup)).toEqual({ roleBefore: "member", appliedRole: "admin" });
		// Nobody outside the group, and never the owner, is changed.
		expect(await roleOf(U.unmapped)).toBe("member");
		expect(await roleOf(U.outsider)).toBe("member");
		expect(await roleOf(U.owner)).toBe("owner");
		expect(await managedRow(U.owner)).toBeUndefined();

		// A person changes the mapped member's role by hand; the next reconcile reverts it.
		await handSetRole(U.inGroup, "member");
		const reverted = await port().reconcileGroups({ organizationId: ORG, userId: U.inGroup });
		expect(reverted).toEqual({ ok: true, value: { teamsAdded: [], teamsRemoved: [], roleSet: "admin" } });
		expect(await roleOf(U.inGroup)).toBe("admin");

		const deleted = await runWithActor(ADMIN, () => deleteGroupMapping({ id: created.data.id }));
		if (!deleted.ok) throw new Error(`deleteGroupMapping refused: ${JSON.stringify(deleted.error)}`);
		expect(await roleOf(U.inGroup)).toBe("member");
		expect(await managedRow(U.inGroup)).toBeUndefined();
	});

	it("linking a team removes the people the preview named, refuses hand edits, and unlinking removes its members", async () => {
		const source = { kind: "claim" as const, claimGroupId: GROUP };
		const preview = await computeLinkTeamPreview(ORG, TEAM, source);
		expect(preview?.alreadyLinked).toBe(false);
		// The owner is neither removed nor added: the identity provider never touches an owner.
		expect(preview?.wouldRemove.map((p) => p.userId)).toEqual([U.onTeam]);
		expect(preview?.wouldAdd.map((p) => p.userId)).toEqual([U.inGroup]);

		const linked = await runWithActor(ADMIN, () =>
			linkTeamToGroup({ teamId: TEAM, source, confirmRemovals: [U.onTeam] }),
		);
		if (!linked.ok) throw new Error(`linkTeamToGroup refused: ${JSON.stringify(linked.error)}`);
		expect(await roster()).toEqual([U.owner, U.inGroup].sort());

		// A person's hand edit of the linked team is refused, adding and removing alike, naming the
		// group it follows (#8651 Q5).
		const refusal = teamManagedByIdpRefusal("Engineering");
		expect(refusal.message).toContain('through the group "Engineering"');
		const add = await addTeamMembership({ actorUserId: U.admin, orgId: ORG, teamId: TEAM, userId: U.outsider });
		expect(add).toEqual({ ok: false, refusal });
		const remove = await removeTeamMembership({ actorUserId: U.admin, orgId: ORG, teamId: TEAM, userId: U.inGroup });
		expect(remove).toEqual({ ok: false, refusal });
		expect(await roster()).toEqual([U.owner, U.inGroup].sort());

		// An owner is the exception (#8651 Q11): the identity provider never moves an owner, so an
		// owner may leave a linked team and join it again by hand, and the reconcile leaves it be.
		const ownerLeaves = await removeTeamMembership({ actorUserId: U.admin, orgId: ORG, teamId: TEAM, userId: U.owner });
		expect(ownerLeaves).toEqual({ ok: true, value: { removed: true } });
		expect(await roster()).toEqual([U.inGroup]);
		const ownerJoins = await addTeamMembership({ actorUserId: U.admin, orgId: ORG, teamId: TEAM, userId: U.owner });
		expect(ownerJoins.ok).toBe(true);
		await port().reconcileGroups({ organizationId: ORG, userId: U.owner });
		expect(await roster()).toEqual([U.owner, U.inGroup].sort());

		// Leaving the group takes the member off the linked team at the next reconcile.
		await db()
			.delete(idpClaimGroupMember)
			.where(and(eq(idpClaimGroupMember.group_id, GROUP), eq(idpClaimGroupMember.user_id, U.inGroup)));
		await port().reconcileGroups({ organizationId: ORG, userId: U.inGroup });
		expect(await roster()).toEqual([U.owner]);
		await db().insert(idpClaimGroupMember).values({ group_id: GROUP, user_id: U.inGroup, org_id: ORG });
		await port().reconcileGroups({ organizationId: ORG, userId: U.inGroup });
		expect(await roster()).toEqual([U.owner, U.inGroup].sort());

		const unlinked = await runWithActor(ADMIN, () => deleteGroupMapping({ id: linked.data.id }));
		if (!unlinked.ok) throw new Error(`deleteGroupMapping refused: ${JSON.stringify(unlinked.error)}`);
		expect(await roster()).toEqual([U.owner]);
		expect(await port().isTeamManaged({ organizationId: ORG, teamId: TEAM })).toBe(false);
	});

	it("the sweep re-applies drift", async () => {
		const created = await runWithActor(ADMIN, () =>
			createRoleMapping({ source: { kind: "claim", claimGroupId: GROUP }, role: "admin" }),
		);
		if (!created.ok) throw new Error(`createRoleMapping refused: ${JSON.stringify(created.error)}`);
		expect(await roleOf(U.inGroup)).toBe("admin");

		await handSetRole(U.inGroup, "member");
		const stop = startEnterpriseWorkers();
		try {
			await vi.waitFor(async () => expect(await roleOf(U.inGroup)).toBe("admin"), { timeout: 15_000, interval: 200 });
		} finally {
			await stop();
		}
		expect(await roleOf(U.owner)).toBe("owner");

		const deleted = await runWithActor(ADMIN, () => deleteGroupMapping({ id: created.data.id }));
		if (!deleted.ok) throw new Error(`deleteGroupMapping refused: ${JSON.stringify(deleted.error)}`);
		expect(await roleOf(U.inGroup)).toBe("member");
	});
});
