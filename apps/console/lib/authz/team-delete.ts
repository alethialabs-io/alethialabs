// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE ONE WRITE PATH for deleting a team. The console's Teams page (the `deleteTeam` server action) and
// `alethia teams delete` (DELETE /api/cli/orgs/:id/teams/:teamId) both call it. The auth library's
// `/organization/remove-team` endpoint is refused at app/api/auth/[...all]/route.ts, so it is not a
// second path.
//
// A team's grants are rows whose principal is the team. No foreign key ties them to the team, so
// deleting the team row alone left them behind, and its tuples went on resolving through the team's
// membership tuples. Here the delete is a grant revoke for every grant the team carries:
//
//   1. the caller's membership role may delete teams (owners and admins, `membershipMayManageTeams`);
//   2. the target rules (`teamDeleteRefusal`, lib/authz/access-guards.ts): only an owner revokes a
//      grant that reaches an owner, and lifting the team's denies is a restore for all of its members;
//   3. in ONE transaction: the team's grant rows, then the team (its `team_member` rows cascade). Each
//      deleted grant row queues its tuple repair in the same transaction (lib/authz/tuple-repair.ts);
//   4. after the commit, each grant's tuples are removed through the reconcile — every ALLOW first,
//      then the DENIES, so no moment exists where a deny is gone and an allow it excluded still
//      resolves — and the members' team tuples are dropped. The answer says whether the removal finished (`revoked`) or is still being
//      retried (`propagating`).

import { and, eq } from "drizzle-orm";
import { type AccessGuardCode, teamDeleteRefusal } from "@/lib/authz/access-guards";
import { recordActivity } from "@/lib/authz/activity";
import { type RevokeState, removeGrantAccess, scopedGrantOfRow } from "@/lib/authz/grant-revoke";
import { membershipMayManageTeams } from "@/lib/authz/org-access-control";
import { activeMembershipRole } from "@/lib/authz/team-membership";
import { getTupleSync } from "@/lib/authz/tuple-sync";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { grants, team, teamMember } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";

/** What deleting a team came to. */
export type TeamDeleteOutcome =
	| { kind: "done"; state: RevokeState }
	/** The caller's membership role may not delete teams. */
	| { kind: "forbidden" }
	/** No team of the actor's org has that id. */
	| { kind: "not-found" }
	| { kind: "refused"; code: AccessGuardCode };

/**
 * Deletes team `teamId` of the actor's org and revokes every grant it carries, after the checks in the
 * file header. The actor is already through the PDP (`member:manage_members`).
 */
export async function deleteTeamAndGrants(actor: Actor, teamId: string): Promise<TeamDeleteOutcome> {
	const role = await activeMembershipRole(actor.userId, actor.orgId);
	if (role === null || !membershipMayManageTeams(role, "delete")) return { kind: "forbidden" };

	const db = getServiceDb();
	const [found] = await db
		.select({ id: team.id, name: team.name })
		.from(team)
		.where(and(eq(team.id, teamId), eq(team.organizationId, actor.orgId)))
		.limit(1);
	if (!found) return { kind: "not-found" };

	const refused = await teamDeleteRefusal(actor, teamId);
	if (refused !== null) return { kind: "refused", code: refused };

	const removed = await db.transaction(async (tx) => {
		const members = await tx
			.select({ userId: teamMember.userId })
			.from(teamMember)
			.where(eq(teamMember.teamId, teamId));
		const rows = await tx
			.delete(grants)
			.where(and(eq(grants.org_id, actor.orgId), eq(grants.principal_type, "team"), eq(grants.principal_id, teamId)))
			.returning();
		await tx.delete(team).where(and(eq(team.id, teamId), eq(team.organizationId, actor.orgId)));
		return { members: members.map((m) => m.userId), rows };
	});

	let state: RevokeState = "revoked";
	// Allows before denies (see the header). The rows went in one statement, so their order is the
	// tuple removal's alone.
	const ordered = [...removed.rows].sort((a, b) => Number(a.effect === "deny") - Number(b.effect === "deny"));
	for (const row of ordered) {
		const grant = scopedGrantOfRow(row);
		if (grant === null) continue;
		if ((await removeGrantAccess(actor.orgId, grant)) === "propagating") state = "propagating";
	}
	const sync = getTupleSync();
	for (const userId of removed.members) {
		try {
			await sync.removeTeamMember(teamId, userId);
		} catch (err: unknown) {
			log.error("[authz] team member tuple removal failed", { err, team_id: teamId, user_id: userId });
		}
	}
	recordActivity(actor, "delete", { type: "team", id: teamId }, { resourceName: found.name });
	return { kind: "done", state };
}
