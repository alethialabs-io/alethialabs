// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (EDN-E6-UI, #8651): the backend half of the maintainer's answers, in the ENTERPRISE
// edition against real Postgres, through the real actor seam and the real PDP (grants seeded with
// `ensureMemberGrant`, `can()` never stubbed):
//
//   * Q1  the source-switch preview counts exactly who a switch takes off which team, owners aside;
//   * Q2  a team link comes off after the licence lapses; a role mapping does not;
//   * Q3  the Teams and Members reads say which group links a team and which mapping sets a role;
//   * Q4  a hand change of a mapped member's role is refused at the auth route, naming the group,
//         and only while the organization holds the entitlement;
//   * Q6  the missing-groups-claim read counts the capture's activity entries, never who;
//   * Q7  the claim values seen are the organization's own, newest first, marked when mapped.
//
// REQUIRES `ee/dist/index.js` (`pnpm -F @alethia/ee build`), as group-mapping-reconcile.test.ts does.

import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
	const previousEdition = process.env.ALETHIA_EDITION;
	process.env.ALETHIA_EDITION = "enterprise";
	return { previousEdition };
});

vi.mock("@/lib/billing/seats", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/billing/seats")>()),
	syncOrgSeats: async (): Promise<void> => undefined,
}));

import { orgActionRefusal } from "@/app/api/auth/[...all]/member-guards";
import { createRoleMapping, deleteGroupMapping, linkTeamToGroup } from "@/app/server/actions/sso-group-mapping";
import { runWithActor } from "@/lib/authz/actor-context";
import { ensureMemberGrant } from "@/lib/authz/grants";
import { seedAuthz } from "@/lib/authz/seed";
import { teamMembershipKey } from "@/lib/authz/team-membership";
import type { Actor, Entitlements } from "@/lib/authz/types";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";
import { getServiceDb } from "@/lib/db";
import {
	authzActivityLog,
	grants,
	idpClaimGroup,
	idpClaimGroupMember,
	idpClaimValueSeen,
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
import { editionState } from "@/lib/enterprise";
import { mappedRoleChangeRefusal, rolesManagedBy, teamsManagedBy } from "@/lib/queries/idp-managed";
import {
	computeGroupSourceSwitchPreview,
	readClaimValuesSeen,
	readGroupClaimMissing,
} from "@/lib/rpc/procedures/sso-group-mapping";
import { describeIfDb, purgeAuthzActivityLog } from "./db";

afterAll(() => {
	if (h.previousEdition === undefined) delete process.env.ALETHIA_EDITION;
	else process.env.ALETHIA_EDITION = h.previousEdition;
});

const RUN = randomUUID().slice(0, 8);
const ORG = randomUUID();
const OTHER_ORG = randomUUID();
const PROVIDER = randomUUID();
const OTHER_PROVIDER = randomUUID();
const GROUP = randomUUID(); // claim group "Engineering"
const ADMINS = randomUUID(); // claim group "Admins", mapped to the admin role
const TEAM = randomUUID();

const U = {
	admin: randomUUID(), // acts; role admin
	owner: randomUUID(), // on TEAM and in GROUP; role owner — never counted, never moved
	inGroup: randomUUID(), // in GROUP and in ADMINS; role member
	onTeam: randomUUID(), // in GROUP; role member
};
const ALL_USERS = Object.values(U);

const ENTITLED: Entitlements = { ...COMMUNITY_ENTITLEMENTS, teams: true, sso: true, groupMapping: true };
const ADMIN: Actor = { credential: "session", userId: U.admin, orgId: ORG, entitlements: ENTITLED };
const LAPSED: Actor = { ...ADMIN, entitlements: { ...ENTITLED, groupMapping: false } };

const db = () => getServiceDb();

/** The team's roster, as user ids, sorted. */
async function roster(): Promise<string[]> {
	const rows = await db().select({ userId: teamMember.userId }).from(teamMember).where(eq(teamMember.teamId, TEAM));
	return rows.map((r) => r.userId).sort();
}

/** The member row id of `userId` in the org. */
async function memberIdOf(userId: string): Promise<string> {
	const [row] = await db()
		.select({ id: member.id })
		.from(member)
		.where(and(eq(member.organizationId, ORG), eq(member.userId, userId)));
	if (!row) throw new Error(`no member row for ${userId}`);
	return row.id;
}

describeIfDb("EDN-E6-UI group-mapping reads and refusals (enterprise edition)", () => {
	let teamLink = "";
	let roleMapping = "";

	beforeAll(async () => {
		const edition = editionState();
		if (edition.kind !== "enterprise") throw new Error(`expected the enterprise edition, got ${edition.kind}`);
		await seedAuthz();

		await db()
			.insert(user)
			.values(ALL_USERS.map((id) => ({ id, email: `it-gmui-${id}@example.test` })));
		await db()
			.insert(organization)
			.values([
				{ id: ORG, name: `it-gmui-${RUN}` },
				{ id: OTHER_ORG, name: `it-gmui-other-${RUN}` },
			]);
		await db().insert(organizationBilling).values({ organizationId: ORG, plan: "enterprise", status: "active" });
		await db().insert(orgSignInPolicy).values({ org_id: ORG, group_source: "sso_claim" });
		await db().insert(member).values([
			{ organizationId: ORG, userId: U.admin, role: "admin" },
			{ organizationId: ORG, userId: U.owner, role: "owner" },
			{ organizationId: ORG, userId: U.inGroup, role: "member" },
			{ organizationId: ORG, userId: U.onTeam, role: "member" },
		]);
		for (const [userId, role] of [
			[U.admin, "admin"],
			[U.owner, "owner"],
			[U.inGroup, "member"],
			[U.onTeam, "member"],
		] as const) {
			await ensureMemberGrant(ORG, userId, role);
		}
		await db()
			.insert(ssoProvider)
			.values([
				{
					id: PROVIDER,
					issuer: "https://idp.example.test",
					domain: `${RUN}.example.test`,
					providerId: `it-gmui-${RUN}`,
					userId: U.admin,
					organizationId: ORG,
					domainVerified: true,
				},
				{
					id: OTHER_PROVIDER,
					issuer: "https://other-idp.example.test",
					domain: `other-${RUN}.example.test`,
					providerId: `it-gmui-other-${RUN}`,
					userId: U.admin,
					organizationId: OTHER_ORG,
					domainVerified: true,
				},
			]);
		await db()
			.insert(idpClaimGroup)
			.values([
				{ id: GROUP, org_id: ORG, sso_provider_id: PROVIDER, claim_value: `Eng-${RUN}`, label: "Engineering" },
				{ id: ADMINS, org_id: ORG, sso_provider_id: PROVIDER, claim_value: `Adm-${RUN}`, label: "Admins" },
			]);
		await db().insert(idpClaimGroupMember).values([
			{ group_id: GROUP, user_id: U.inGroup, org_id: ORG },
			{ group_id: GROUP, user_id: U.onTeam, org_id: ORG },
			{ group_id: GROUP, user_id: U.owner, org_id: ORG },
			{ group_id: ADMINS, user_id: U.inGroup, org_id: ORG },
		]);
		await db().insert(team).values({ id: TEAM, name: `it-gmui-${RUN}`, organizationId: ORG, memberCount: 1 });
		await db()
			.insert(teamMember)
			.values({ teamId: TEAM, userId: U.owner, membershipKey: teamMembershipKey(TEAM, U.owner) });

		const linked = await runWithActor(ADMIN, () =>
			linkTeamToGroup({ teamId: TEAM, source: { kind: "claim", claimGroupId: GROUP }, confirmRemovals: [] }),
		);
		if (!linked.ok) throw new Error(`linkTeamToGroup refused: ${JSON.stringify(linked.error)}`);
		teamLink = linked.data.id;
		const mapped = await runWithActor(ADMIN, () =>
			createRoleMapping({ source: { kind: "claim", claimGroupId: ADMINS }, role: "admin" }),
		);
		if (!mapped.ok) throw new Error(`createRoleMapping refused: ${JSON.stringify(mapped.error)}`);
		roleMapping = mapped.data.id;
	});

	afterAll(async () => {
		await db().delete(idpGroupMapping).where(inArray(idpGroupMapping.org_id, [ORG, OTHER_ORG]));
		await db().delete(idpManagedMemberRole).where(eq(idpManagedMemberRole.org_id, ORG));
		await db().delete(idpClaimGroup).where(eq(idpClaimGroup.org_id, ORG));
		await db().delete(team).where(eq(team.organizationId, ORG));
		await db().delete(grants).where(eq(grants.org_id, ORG));
		await purgeAuthzActivityLog(inArray(authzActivityLog.org_id, [ORG, OTHER_ORG]));
		await db().delete(member).where(eq(member.organizationId, ORG));
		await db().delete(ssoProvider).where(inArray(ssoProvider.organizationId, [ORG, OTHER_ORG]));
		await db().delete(organization).where(inArray(organization.id, [ORG, OTHER_ORG]));
		await db().delete(user).where(inArray(user.id, ALL_USERS));
	});

	it("the link put the group's members on the team, and the reads say which group the team follows", async () => {
		expect(await roster()).toEqual([U.owner, U.inGroup, U.onTeam].sort());
		const managed = await teamsManagedBy(ORG, [TEAM]);
		expect(managed.get(TEAM)).toEqual({
			mappingId: teamLink,
			group: "Engineering",
			sourceKind: "claim",
			providerId: `it-gmui-${RUN}`,
		});
		const roles = await rolesManagedBy(ORG, [U.inGroup, U.onTeam, U.owner]);
		expect(roles.get(U.inGroup)).toEqual({ role: "admin", groups: ["Admins"] });
		expect(roles.has(U.onTeam)).toBe(false);
		expect(roles.has(U.owner)).toBe(false);
	});

	it("previews a switch to SCIM exactly: the claim team is emptied of everyone but the owner", async () => {
		const preview = await computeGroupSourceSwitchPreview(ORG, "scim");
		expect(preview.from).toBe("sso_claim");
		expect(preview.stopping.teams).toEqual([
			expect.objectContaining({ teamId: TEAM, group: "Engineering", wouldRemove: 2, wouldAdd: 0, emptied: true }),
		]);
		expect(preview.stopping.roles).toEqual([expect.objectContaining({ role: "admin", group: "Admins", people: 1 })]);
		expect(preview.starting).toEqual({ teams: [], roles: [] });
		expect(preview.peopleTakenOff).toBe(2);
		expect(preview.teamsLosingPeople).toBe(1);
		expect(preview.rolesRestored).toBe(1);
		// A preview changes nothing.
		expect(await roster()).toEqual([U.owner, U.inGroup, U.onTeam].sort());
		// The same source moves nobody.
		const same = await computeGroupSourceSwitchPreview(ORG, "sso_claim");
		expect(same.peopleTakenOff).toBe(0);
		expect(same.stopping.teams).toEqual([]);
	});

	it("refuses a hand change of a mapped member's role at the auth route, naming the group (Q4)", async () => {
		const memberId = await memberIdOf(U.inGroup);
		const refused = await orgActionRefusal("update-member-role", { memberId, role: "viewer", organizationId: ORG }, U.admin, ORG);
		expect(refused?.status).toBe(403);
		expect(await refused?.json()).toEqual({
			code: "ROLE_MANAGED_BY_IDP",
			message:
				'This member\'s role is set by your identity provider through the group "Admins". Change the group in your identity provider, or remove the mapping in Single sign-on › Group mapping.',
		});
		// A member no mapping manages is left to better-auth.
		const free = await orgActionRefusal(
			"update-member-role",
			{ memberId: await memberIdOf(U.onTeam), role: "viewer", organizationId: ORG },
			U.admin,
			ORG,
		);
		expect(free).toBeNull();
		// With the entitlement lapsed nothing would set the role back, so the hand change stands.
		expect(await mappedRoleChangeRefusal(ORG, memberId, async () => false)).toBeNull();
	});

	it("counts the sign-ins without a groups claim, never naming who (Q6)", async () => {
		await db()
			.insert(authzActivityLog)
			.values([
				{ org_id: ORG, actor_id: U.onTeam, action: "sso_group_claim_missing", resource_type: "sso_provider", resource_id: PROVIDER, decision: false },
				{ org_id: ORG, actor_id: U.inGroup, action: "sso_group_claim_missing", resource_type: "sso_provider", resource_id: PROVIDER, decision: false },
				{ org_id: OTHER_ORG, actor_id: U.admin, action: "sso_group_claim_missing", resource_type: "sso_provider", resource_id: OTHER_PROVIDER, decision: false },
			]);
		const missing = await runWithActor(ADMIN, () => readGroupClaimMissing());
		expect(missing.count).toBe(2);
		expect(missing.days).toBe(7);
		expect(missing.lastAt).not.toBeNull();
		expect(Object.keys(missing).sort()).toEqual(["count", "days", "lastAt"]);
	});

	it("lists the org's own claim values seen, newest first, marking the mapped one (Q7)", async () => {
		await db()
			.insert(idpClaimValueSeen)
			.values([
				{ org_id: ORG, sso_provider_id: PROVIDER, claim_value: `Eng-${RUN}`, last_seen_at: new Date(Date.now() - 60_000) },
				{ org_id: ORG, sso_provider_id: PROVIDER, claim_value: `New-${RUN}` },
				{ org_id: OTHER_ORG, sso_provider_id: OTHER_PROVIDER, claim_value: `Theirs-${RUN}` },
			]);
		const seen = await runWithActor(ADMIN, () => readClaimValuesSeen());
		expect(seen.map((v) => [v.claimValue, v.mapped])).toEqual([
			[`New-${RUN}`, false],
			[`Eng-${RUN}`, true],
		]);
	});

	it("after a lapse, a team link still comes off and a role mapping does not (Q2)", async () => {
		const role = await runWithActor(LAPSED, () => deleteGroupMapping({ id: roleMapping }));
		expect(!role.ok && role.error.kind).toBe("entitlement");
		const link = await runWithActor(LAPSED, () => deleteGroupMapping({ id: teamLink }));
		if (!link.ok) throw new Error(`deleteGroupMapping refused: ${JSON.stringify(link.error)}`);
		expect(await roster()).toEqual([U.owner]);
		expect((await teamsManagedBy(ORG, [TEAM])).size).toBe(0);
	});
});
