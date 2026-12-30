// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the member and team flows that change who a deny grant reaches, against real Postgres
// and the real community PDP.
//
//   · a member's role change and a reactivation write their role grant again and keep every other
//     grant on them — the org-wide deny above all, and a custom role given to them org-wide;
//   · a suspension takes their allow grants and keeps their denies, so suspend → reactivate does not
//     lift a deny;
//   · putting a person on a team that carries deny grants denies them what the team's denies exclude,
//     so only an owner puts an owner there, and nobody locks the org out of managing members that way
//     (`teamRosterRefusal`, "add");
//   · taking a person off such a team gives back what those denies excluded: never for the actor
//     themselves, otherwise within the actor's own permissions, and an owner signed in passes
//     (`teamRosterRefusal`, "remove");
//   · putting a person on a team that carries ALLOW grants gives them what those confer, so it is held
//     to the actor's own permissions, as creating the grants directly is (`teamRosterRefusal`, "add");
//   · deleting a team revokes every grant it carries in the same transaction as the team, and is
//     refused when it would revoke a grant reaching an owner (non-owner actor) or lift a deny that
//     reaches the actor or gives back what the actor does not hold (`deleteTeamAndGrants`).
//
// The tuple writer is the community build's no-op, so what is held is the rows and the refusals; the
// ee writer's order for the same flows is ee/src/fga-tuple-sync-writer.test.ts. Unique ids per run;
// cleaned up.

import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { teamRosterRefusal } from "@/lib/authz/access-guards";
import { ensureMemberGrant } from "@/lib/authz/grants";
import { setMemberSuspended } from "@/lib/authz/member-lifecycle";
import { deleteTeamAndGrants } from "@/lib/authz/team-delete";
import { BUILTIN_ROLE_IDS } from "@/lib/authz/registry";
import { seedAuthz } from "@/lib/authz/seed";
import type { Actor, CredentialKind } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import {
	authzActivityLog,
	authzTupleRepair,
	grants,
	member,
	organization,
	role,
	rolePermission,
	team,
	teamMember,
	user,
} from "@/lib/db/schema";
import { describeIfDb, purgeAuthzActivityLog } from "./db";

const ORG = randomUUID();
const BOSS = randomUUID(); // the org's one active owner
const ADMIN = randomUUID(); // admin: member:manage_members ✓, billing ✗
const TARGET = randomUUID(); // a viewer the flows act on
const DENY_TEAM = randomUUID(); // carries an org-wide deny of billing:manage_billing
const MANAGERS_DENY_TEAM = randomUUID(); // carries an org-wide deny of member:manage_members
const PLAIN_TEAM = randomUUID(); // carries no deny
const BILLING_TEAM = randomUUID(); // carries an org-wide ALLOW of billing:manage_billing
const DEPLOY_TEAM = randomUUID(); // carries an org-wide ALLOW of project:deploy
const USERS = [BOSS, ADMIN, TARGET];
const TEAMS = [DENY_TEAM, MANAGERS_DENY_TEAM, PLAIN_TEAM, BILLING_TEAM, DEPLOY_TEAM];
/** Teams the delete tests create, one per test, so a delete does not take a shared team away. */
const DELETE_TEAMS: string[] = [];

/** Creates a team in ORG with `members` on it, answering its id. */
async function freshTeam(name: string, members: readonly string[]): Promise<string> {
	const id = randomUUID();
	DELETE_TEAMS.push(id);
	await getServiceDb().insert(team).values({ id, name, organizationId: ORG });
	if (members.length > 0) {
		await getServiceDb().insert(teamMember).values(members.map((userId) => ({ teamId: id, userId })));
	}
	return id;
}

/** The grant rows whose principal is team `teamId`. */
async function grantsOfTeam(teamId: string): Promise<number> {
	const rows = await getServiceDb()
		.select({ id: grants.id })
		.from(grants)
		.where(and(eq(grants.principal_type, "team"), eq(grants.principal_id, teamId)));
	return rows.length;
}

/** An actor in ORG on `credential`. */
function actorFor(userId: string, credential: CredentialKind = "session"): Actor {
	return { credential, userId, orgId: ORG };
}

/** Seeds one grant row in ORG, answering its id. */
async function seedGrant(values: {
	principalType: "user" | "team";
	principalId: string;
	effect: "allow" | "deny";
	roleId?: string;
	permissionKey?: string;
}): Promise<string> {
	const [row] = await getServiceDb()
		.insert(grants)
		.values({
			org_id: ORG,
			principal_type: values.principalType,
			principal_id: values.principalId,
			effect: values.effect,
			role_id: values.roleId ?? null,
			permission_key: values.permissionKey ?? null,
			resource_type: "org",
			resource_id: null,
		})
		.returning({ id: grants.id });
	return row.id;
}

/** TARGET's grants in ORG as `effect role|key`, sorted. */
async function grantsOfTarget(): Promise<string[]> {
	const rows = await getServiceDb()
		.select({ effect: grants.effect, roleId: grants.role_id, key: grants.permission_key })
		.from(grants)
		.where(and(eq(grants.org_id, ORG), eq(grants.principal_id, TARGET)));
	return rows.map((r) => `${r.effect} ${r.roleId ?? r.key}`).sort();
}

describeIfDb("member and team flows keep and guard deny grants", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		await seedAuthz();
		await db.insert(user).values(USERS.map((id) => ({ id, email: `it-denyflow-${id}@example.test` })));
		await db.insert(organization).values({ id: ORG, name: `denyflow-${ORG.slice(0, 8)}` });
		await db.insert(member).values([
			{ organizationId: ORG, userId: BOSS, role: "owner", status: "active" },
			{ organizationId: ORG, userId: ADMIN, role: "admin", status: "active" },
			{ organizationId: ORG, userId: TARGET, role: "viewer", status: "active" },
		]);
		await db.insert(team).values([
			{ id: DENY_TEAM, name: "no-billing", organizationId: ORG },
			{ id: MANAGERS_DENY_TEAM, name: "no-managing", organizationId: ORG },
			{ id: PLAIN_TEAM, name: "plain", organizationId: ORG },
			{ id: BILLING_TEAM, name: "billing", organizationId: ORG },
			{ id: DEPLOY_TEAM, name: "deploy", organizationId: ORG },
		]);
	});

	beforeEach(async () => {
		await seedGrant({ principalType: "user", principalId: BOSS, effect: "allow", roleId: BUILTIN_ROLE_IDS.owner });
		await seedGrant({ principalType: "user", principalId: ADMIN, effect: "allow", roleId: BUILTIN_ROLE_IDS.admin });
		await seedGrant({ principalType: "user", principalId: TARGET, effect: "allow", roleId: BUILTIN_ROLE_IDS.viewer });
		await seedGrant({ principalType: "team", principalId: DENY_TEAM, effect: "deny", permissionKey: "billing:manage_billing" });
		await seedGrant({ principalType: "team", principalId: MANAGERS_DENY_TEAM, effect: "deny", permissionKey: "member:manage_members" });
		await seedGrant({ principalType: "team", principalId: BILLING_TEAM, effect: "allow", permissionKey: "billing:manage_billing" });
		await seedGrant({ principalType: "team", principalId: DEPLOY_TEAM, effect: "allow", permissionKey: "project:deploy" });
	});

	afterEach(async () => {
		const db = getServiceDb();
		await db.delete(grants).where(eq(grants.org_id, ORG));
		await db.delete(role).where(and(eq(role.organization_id, ORG), eq(role.is_builtin, false)));
		await db.delete(teamMember).where(inArray(teamMember.teamId, [...TEAMS, ...DELETE_TEAMS]));
		await db.update(member).set({ status: "active" }).where(eq(member.organizationId, ORG));
	});

	afterAll(async () => {
		const db = getServiceDb();
		await db.delete(grants).where(eq(grants.org_id, ORG));
		await db.delete(authzTupleRepair).where(eq(authzTupleRepair.org_id, ORG));
		await db.delete(role).where(eq(role.organization_id, ORG));
		await db.delete(team).where(inArray(team.id, [...TEAMS, ...DELETE_TEAMS]));
		await purgeAuthzActivityLog(eq(authzActivityLog.org_id, ORG));
		await db.delete(member).where(eq(member.organizationId, ORG));
		await db.delete(organization).where(eq(organization.id, ORG));
		await db.delete(user).where(inArray(user.id, USERS));
	});

	describe("a member's role grant", () => {
		it("a role change replaces the role grant and keeps the deny and a custom role given org-wide", async () => {
			const custom = randomUUID();
			await getServiceDb().insert(role).values({ id: custom, organization_id: ORG, name: "Deployers", is_builtin: false });
			await getServiceDb().insert(rolePermission).values({ role_id: custom, permission_key: "project:deploy" });
			await seedGrant({ principalType: "user", principalId: TARGET, effect: "deny", permissionKey: "project:destroy" });
			await seedGrant({ principalType: "user", principalId: TARGET, effect: "allow", roleId: custom });

			await ensureMemberGrant(ORG, TARGET, "operator");

			expect(await grantsOfTarget()).toEqual(
				[`allow ${BUILTIN_ROLE_IDS.operator}`, `allow ${custom}`, "deny project:destroy"].sort(),
			);
		});

		it("suspend → reactivate takes the allows, keeps the deny, and writes the role grant back", async () => {
			await seedGrant({ principalType: "user", principalId: TARGET, effect: "deny", permissionKey: "project:destroy" });

			const suspended = await setMemberSuspended({ orgId: ORG, userId: TARGET, reason: "test", suspended: true });
			expect(suspended).toEqual({ ok: true, value: { changed: true } });
			expect(await grantsOfTarget()).toEqual(["deny project:destroy"]);

			const back = await setMemberSuspended({ orgId: ORG, userId: TARGET, reason: "test", suspended: false });
			expect(back).toEqual({ ok: true, value: { changed: true } });
			expect(await grantsOfTarget()).toEqual([`allow ${BUILTIN_ROLE_IDS.viewer}`, "deny project:destroy"].sort());
		});
	});

	describe("putting a person on a team that carries a deny", () => {
		it("a team without a deny adds no rule", async () => {
			expect(await teamRosterRefusal(actorFor(ADMIN), "add", PLAIN_TEAM, BOSS)).toBeNull();
		});

		it("only an owner puts an owner on it", async () => {
			expect(await teamRosterRefusal(actorFor(ADMIN), "add", DENY_TEAM, BOSS)).toBe("owner_target");
			expect(await teamRosterRefusal(actorFor(BOSS), "add", DENY_TEAM, BOSS)).toBeNull();
			expect(await teamRosterRefusal(actorFor(ADMIN), "add", DENY_TEAM, TARGET)).toBeNull();
		});

		it("nobody takes member:manage_members from themselves, or from the last owner, by a roster change", async () => {
			expect(await teamRosterRefusal(actorFor(ADMIN), "add", MANAGERS_DENY_TEAM, ADMIN)).toBe("manager_lockout");
			expect(await teamRosterRefusal(actorFor(BOSS), "add", MANAGERS_DENY_TEAM, BOSS)).toBe("manager_lockout");
			expect(await teamRosterRefusal(actorFor(ADMIN), "add", MANAGERS_DENY_TEAM, TARGET)).toBeNull();
		});
	});

	describe("taking a person off a team that carries a deny", () => {
		it("a team without a deny adds no rule", async () => {
			expect(await teamRosterRefusal(actorFor(ADMIN), "remove", PLAIN_TEAM, TARGET)).toBeNull();
		});

		it("is held to the actor's own permissions on what comes back", async () => {
			// The admin does not hold billing:manage_billing, so they may not give it back.
			expect(await teamRosterRefusal(actorFor(ADMIN), "remove", DENY_TEAM, TARGET)).toBe("restore_exceeds_privilege");
			// The admin holds member:manage_members, so they may give that back to someone else.
			expect(await teamRosterRefusal(actorFor(ADMIN), "remove", MANAGERS_DENY_TEAM, TARGET)).toBeNull();
		});

		it("is never for the actor themselves, unless an owner signed in", async () => {
			expect(await teamRosterRefusal(actorFor(ADMIN), "remove", MANAGERS_DENY_TEAM, ADMIN)).toBe(
				"restore_exceeds_privilege",
			);
			expect(await teamRosterRefusal(actorFor(BOSS), "remove", DENY_TEAM, BOSS)).toBeNull();
			expect(await teamRosterRefusal(actorFor(BOSS, "cli_session"), "remove", DENY_TEAM, TARGET)).toBeNull();
		});
	});

	describe("putting a person on a team that carries allow grants", () => {
		it("is held to the actor's own permissions on what the team confers", async () => {
			// The admin does not hold billing:manage_billing, so they may not confer it through a team.
			expect(await teamRosterRefusal(actorFor(ADMIN), "add", BILLING_TEAM, TARGET)).toBe("roster_exceeds_privilege");
			expect(await teamRosterRefusal(actorFor(BOSS), "add", BILLING_TEAM, TARGET)).toBeNull();
			// The admin holds project:deploy, so they may.
			expect(await teamRosterRefusal(actorFor(ADMIN), "add", DEPLOY_TEAM, TARGET)).toBeNull();
		});

		it("taking a person off a team that carries only allows adds no rule", async () => {
			expect(await teamRosterRefusal(actorFor(ADMIN), "remove", BILLING_TEAM, TARGET)).toBeNull();
		});
	});

	describe("deleting a team", () => {
		it("revokes every grant it carries with the team, and queues their tuple repair", async () => {
			const id = await freshTeam("doomed", [TARGET]);
			await seedGrant({ principalType: "team", principalId: id, effect: "allow", permissionKey: "project:deploy" });
			await seedGrant({ principalType: "team", principalId: id, effect: "deny", permissionKey: "project:destroy" });

			expect(await deleteTeamAndGrants(actorFor(ADMIN), id)).toEqual({ kind: "done", state: "revoked" });

			expect(await grantsOfTeam(id)).toBe(0);
			const left = await getServiceDb().select({ id: team.id }).from(team).where(eq(team.id, id));
			expect(left).toEqual([]);
			const queued = await getServiceDb()
				.select({ id: authzTupleRepair.id })
				.from(authzTupleRepair)
				.where(and(eq(authzTupleRepair.org_id, ORG), eq(authzTupleRepair.principal_id, id)));
			expect(queued.length).toBeGreaterThanOrEqual(2);
		});

		it("a team with no grants is deleted by an admin", async () => {
			const id = await freshTeam("empty", [TARGET]);
			expect(await deleteTeamAndGrants(actorFor(ADMIN), id)).toEqual({ kind: "done", state: "revoked" });
		});

		it("lifting a deny that gives back what the actor does not hold is refused, and changes nothing", async () => {
			const id = await freshTeam("no-billing-2", [TARGET]);
			await seedGrant({ principalType: "team", principalId: id, effect: "deny", permissionKey: "billing:manage_billing" });

			expect(await deleteTeamAndGrants(actorFor(ADMIN), id)).toEqual({
				kind: "refused",
				code: "restore_exceeds_privilege",
			});
			expect(await grantsOfTeam(id)).toBe(1);
		});

		it("lifting a deny that reaches the actor is refused, unless an owner acts for themselves", async () => {
			const id = await freshTeam("no-managing-2", [ADMIN]);
			await seedGrant({ principalType: "team", principalId: id, effect: "deny", permissionKey: "project:destroy" });
			expect(await deleteTeamAndGrants(actorFor(ADMIN), id)).toEqual({
				kind: "refused",
				code: "restore_exceeds_privilege",
			});
			expect(await deleteTeamAndGrants(actorFor(BOSS), id)).toEqual({ kind: "done", state: "revoked" });
		});

		it("only an owner deletes a team whose grants reach an owner", async () => {
			const id = await freshTeam("with-owner", [BOSS]);
			await seedGrant({ principalType: "team", principalId: id, effect: "allow", permissionKey: "project:deploy" });
			expect(await deleteTeamAndGrants(actorFor(ADMIN), id)).toEqual({ kind: "refused", code: "owner_target" });
			expect(await deleteTeamAndGrants(actorFor(BOSS), id)).toEqual({ kind: "done", state: "revoked" });
		});

		it("a viewer may not delete a team, and another org's team is not found", async () => {
			const id = await freshTeam("viewer-target", []);
			expect(await deleteTeamAndGrants(actorFor(TARGET), id)).toEqual({ kind: "forbidden" });
			expect(await deleteTeamAndGrants(actorFor(ADMIN), randomUUID())).toEqual({ kind: "not-found" });
		});
	});
});
