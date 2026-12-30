"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The team reads, the two roster WRITES (#8316) and the team DELETE. Adding and removing a team member,
// and deleting a team, used to be Better Auth's organization endpoints called from the browser; they now
// go through `lib/authz/team-membership.ts` and `lib/authz/team-delete.ts`, the write paths
// `alethia teams members add|remove` and `alethia teams delete` use too, so the console and the CLI
// cannot come to disagree about who may change a team or what a change does.

import { eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { accessGuardRefusal, teamRosterRefusal } from "@/lib/authz/access-guards";
import type { RevokeState } from "@/lib/authz/grant-revoke";
import { authorize, currentActor } from "@/lib/authz/guard";
import { deleteTeamAndGrants } from "@/lib/authz/team-delete";
import {
	addTeamMembership,
	removeTeamMembership,
	type TeamRosterRefusal,
} from "@/lib/authz/team-membership";
import { ForbiddenError } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { team, teamMember, user } from "@/lib/db/schema";
import { type TeamManagedBy, teamsManagedBy } from "@/lib/queries/idp-managed";

/** A team member, light — for the avatar stack on the Teams cards. */
export interface TeamMemberLite {
	userId: string;
	name: string;
	/** 2-letter avatar initials. */
	initials: string;
}

export interface TeamRow {
	id: string;
	name: string;
	memberCount: number;
	/** The team's members (for the avatar stack + distinct grouped count). */
	members: TeamMemberLite[];
	/**
	 * The identity-provider group the team follows, or null (#8651 Q3). A linked team's roster is the
	 * group's: the page marks it "Managed by IdP" and disables hand edits, which the server refuses.
	 */
	managedBy: TeamManagedBy | null;
}

/**
 * The active org's teams with their members. Community: empty (no teams). Read in-process by the
 * artifact-sharing picker; the Teams PAGE reads `members.teams` over GET (lib/rpc/procedures/members.ts).
 */
export async function getTeams(): Promise<TeamRow[]> {
	const actor = await currentActor();
	const db = getServiceDb();
	const teams = await db
		.select({ id: team.id, name: team.name })
		.from(team)
		.where(eq(team.organizationId, actor.orgId));
	if (teams.length === 0) return [];

	const memberRows = await db
		.select({
			teamId: teamMember.teamId,
			userId: user.id,
			name: user.name,
			email: user.email,
		})
		.from(teamMember)
		.innerJoin(user, eq(teamMember.userId, user.id))
		.where(
			inArray(
				teamMember.teamId,
				teams.map((t) => t.id),
			),
		);

	const byTeam = new Map<string, TeamMemberLite[]>();
	for (const r of memberRows) {
		const display = r.name?.trim() || r.email;
		const list = byTeam.get(r.teamId) ?? [];
		list.push({
			userId: r.userId,
			name: display,
			initials: display.slice(0, 2).toUpperCase(),
		});
		byTeam.set(r.teamId, list);
	}

	const managed = await teamsManagedBy(
		actor.orgId,
		teams.map((t) => t.id),
	);
	return teams.map((t) => {
		const members = byTeam.get(t.id) ?? [];
		return { id: t.id, name: t.name, memberCount: members.length, members, managedBy: managed.get(t.id) ?? null };
	});
}

/** The request both roster actions take: which team, and whose place on it (a USER id). */
const rosterChangeInput = z.object({
	teamId: z.uuid(),
	userId: z.uuid(),
});

/**
 * Throws a roster refusal as the action contract's error: the caller's role is a `forbidden`, a team
 * that is not the org's a `not-found`, and a person the change cannot apply to a `conflict` — each
 * with the shared write path's sentence.
 */
function throwRosterRefusal(refusal: TeamRosterRefusal): never {
	if (refusal.kind === "forbidden") {
		throw new ForbiddenError("manage_members", { type: "member" }, refusal.message);
	}
	if (refusal.kind === "not-found") throw new ActionRefusal("not-found", refusal.message);
	throw new ActionRefusal("conflict", refusal.message);
}

/**
 * Puts an organization member on a team in the active org: the PDP's `member:manage_members` first,
 * the target rules for a team carrying deny grants (`teamRosterRefusal`), then the checks and the
 * write `addTeamMembership` makes for the CLI too. Adding someone already on the team succeeds and
 * changes nothing.
 */
export async function addTeamMember(
	raw: z.input<typeof rosterChangeInput>,
): Promise<ActionResult<{ added: boolean }>> {
	return defineAction({
		input: rosterChangeInput,
		run: async ({ input }) => {
			const actor = await authorize("manage_members", { type: "member" });
			const refused = await teamRosterRefusal(actor, "add", input.teamId, input.userId);
			if (refused !== null) throw accessGuardRefusal(refused);
			const outcome = await addTeamMembership({
				actorUserId: actor.userId,
				orgId: actor.orgId,
				teamId: input.teamId,
				userId: input.userId,
			});
			if (!outcome.ok) throwRosterRefusal(outcome.refusal);
			return { added: outcome.value.added };
		},
	})(raw);
}

/**
 * Takes a member off a team in the active org: the PDP's `member:manage_members` first, the restore
 * rule for a team carrying deny grants (`teamRosterRefusal`), then the checks and the write
 * `removeTeamMembership` makes for the CLI too. Their organization membership and role are untouched.
 */
export async function removeTeamMember(
	raw: z.input<typeof rosterChangeInput>,
): Promise<ActionResult<{ removed: true }>> {
	return defineAction({
		input: rosterChangeInput,
		run: async ({ input }) => {
			const actor = await authorize("manage_members", { type: "member" });
			const refused = await teamRosterRefusal(actor, "remove", input.teamId, input.userId);
			if (refused !== null) throw accessGuardRefusal(refused);
			const outcome = await removeTeamMembership({
				actorUserId: actor.userId,
				orgId: actor.orgId,
				teamId: input.teamId,
				userId: input.userId,
			});
			if (!outcome.ok) throwRosterRefusal(outcome.refusal);
			return outcome.value;
		},
	})(raw);
}

/** The request the team delete takes. */
const teamDeleteInput = z.object({ teamId: z.uuid() });

/**
 * Deletes a team of the active org and revokes every grant it carries (`deleteTeamAndGrants`, the path
 * the CLI uses too): the PDP's `member:manage_members` first, then the caller's membership role and the
 * target rules. `state` is `propagating` while removing the revoked grants' access is still retried.
 */
export async function deleteTeam(
	raw: z.input<typeof teamDeleteInput>,
): Promise<ActionResult<{ teamId: string; state: RevokeState }>> {
	return defineAction({
		input: teamDeleteInput,
		run: async ({ input }) => {
			const actor = await authorize("manage_members", { type: "member" });
			const outcome = await deleteTeamAndGrants(actor, input.teamId);
			if (outcome.kind === "forbidden") {
				throw new ForbiddenError(
					"manage_members",
					{ type: "member" },
					"Only an organization owner or admin can delete teams.",
				);
			}
			if (outcome.kind === "not-found") throw new ActionRefusal("not-found", "Team not found.");
			if (outcome.kind === "refused") throw accessGuardRefusal(outcome.code);
			return { teamId: input.teamId, state: outcome.state };
		},
	})(raw);
}
