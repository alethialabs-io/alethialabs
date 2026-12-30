// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE ONE WRITE PATH for a team's roster (#8316). The console's manage-team dialog and the CLI's
// `alethia teams members add|remove` both call these, so the two surfaces cannot drift.
//
// They used to be Better Auth's organization-plugin endpoints (`/organization/add-team-member`,
// `/organization/remove-team-member`), called from the browser. Those sit behind the plugin's
// session middleware, so a CLI token cannot reach them, and minting a session for one would be a
// second, stranger door. So, by the maintainer's ruling of 2026-12-01, these functions repeat what
// the plugin checked (better-auth 1.7 `plugins/organization/routes/crud-team.mjs`), write the rows
// themselves, and perform the side effect the plugin's hooks performed (`ee/src/index.ts`
// `afterAddTeamMember` / `afterRemoveTeamMember`: the OpenFGA `team:T#member@user:U` tuple).
//
// What the CALLER does first, and these do not: the PDP check (`member:manage_members`, through
// `authorize` in the server action and `authorizeCli` + `authorizeCliOrg` in the CLI route), then the
// target rules for a team that carries deny grants (`teamRosterRefusal`, lib/authz/access-guards.ts:
// an add extends those denies to the person, a removal gives back what they excluded). The identity
// provider's own changes (`addTeamMemberAsSystem` / `removeTeamMemberAsSystem`) have no actor to hold
// to them. These
// add the plugin's own rules behind it, in the plugin's order:
//
//   1. the caller holds an ACTIVE membership in the org whose role carries the plugin's permission
//      for the change (`member:update` to add, `member:delete` to remove) — owners and admins. The
//      plugin read `member.role` alone; the auth route's member guard added the `active` half, and it
//      is kept here;
//   2. add: the person being added holds an ACTIVE membership in the org. The plugin accepted any
//      member row, suspended included, and only the FGA writer refused the tuple (#5484) — a
//      suspended member then sat on the roster and got its grants back on reactivation without
//      anyone having added them while active. Refused outright here instead;
//   3. the team belongs to the org — a team id from another org is "not found", never a write there;
//   4. remove: the person is on the team.
//
// The rows are written the way the plugin's adapter wrote them, so a row from either path reads the
// same: `membership_key` is the plugin's SHA-256 of `[teamId, userId]` (the uniqueness boundary —
// two concurrent adds collapse to one row), and `team.member_count` is re-counted in the same
// transaction. Adding someone already on the team is not an error; it answers `added: false`.
//
// A team linked to an identity-provider group is MANAGED by the identity provider (editions identity
// spec §5, Q13): its roster is exactly the group's members, so a person's hand edit of it is refused
// with "managed by your identity provider" — through the console and the CLI alike, because both come
// here. The question is the enterprise module's identity group port (`isTeamManaged`), asked after
// the team is known to be the org's; with no port (community, or no group-mapping module built) no
// team is managed. The identity provider's own changes do not come through `addTeamMembership` /
// `removeTeamMembership`: they come through `addTeamMemberAsSystem` / `removeTeamMemberAsSystem`
// (lib/authz/member-lifecycle.ts), which make the same checks except the caller's role and this one.
//
// The refusal NAMES the group the team follows (#8651 Q5), read from core's own rows
// (lib/queries/idp-managed.ts) once the port has said the team is managed. And an OWNER is the
// exception (#8651 Q11): the identity provider never adds, removes or re-roles an owner, so an
// owner may join or leave a linked team by hand — the reconcile never takes them off again.
//
// The tuple is written AFTER the transaction commits, through `getTupleSync()` — ee's FgaTupleSync
// when the enterprise module is loaded, a no-op in the community build (which runs the Postgres PDP
// and resolves `team_member` at query time). As at every other mirror site, Postgres is the source of
// truth: a failed tuple write is logged, not surfaced as a failed change, and `backfill()` reconciles.

import { createHash } from "node:crypto";
import { and, count, eq } from "drizzle-orm";
import { membershipMayChangeTeamRoster, type TeamRosterChange, toPdpRole } from "@/lib/authz/org-access-control";
import { getTupleSync, type TupleSync } from "@/lib/authz/tuple-sync";
import { getServiceDb, type Tx } from "@/lib/db";
import { member, team, teamMember, user } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";

/** One person on a team, as both surfaces show them. */
export interface TeamRosterEntry {
	userId: string;
	email: string;
	name: string | null;
}

/**
 * Why a roster change was refused. `forbidden` is the caller's role; `not-found` a team that is not
 * the org's; `invalid` a person the change cannot apply to (not an active member, not on the team).
 * Each message is written for a person and safe to show verbatim.
 */
export interface TeamRosterRefusal {
	kind: "forbidden" | "not-found" | "invalid";
	message: string;
}

/** What a roster change answers: its result, or the refusal that stopped it before any write. */
export type TeamRosterOutcome<T> = { ok: true; value: T } | { ok: false; refusal: TeamRosterRefusal };

/** Who is changing which team's roster, and whose place on it. */
export interface TeamRosterRequest {
	/** The caller — already through the PDP. A service token's is the profile that minted it. */
	actorUserId: string;
	orgId: string;
	teamId: string;
	/** The person added or removed (a user id, not a member id). */
	userId: string;
}

/** The slice of the tuple writer a roster change mirrors to. */
export type TeamRosterSync = Pick<TupleSync, "syncTeamMember" | "removeTeamMember">;

/** The refusal sentence for a caller whose role may not make `change`. */
const ROLE_REFUSAL: { readonly [C in TeamRosterChange]: string } = {
	add: "Only an organization owner or admin can add people to a team.",
	remove: "Only an organization owner or admin can remove people from a team.",
};

const TEAM_NOT_FOUND: TeamRosterRefusal = { kind: "not-found", message: "Team not found." };

/** The refusal of a hand edit to a team whose roster the identity provider manages, when its group has no name. */
export const TEAM_MANAGED_BY_IDP: TeamRosterRefusal = {
	kind: "forbidden",
	message:
		"This team's members are managed by your identity provider. Change the group in your identity provider instead.",
};

/**
 * The refusal of a hand edit to a team that follows `group` (#8651 Q5): the generic sentence when the
 * group has no name (a SCIM group the identity provider has since deleted).
 */
export function teamManagedByIdpRefusal(group: string | null): TeamRosterRefusal {
	if (!group) return TEAM_MANAGED_BY_IDP;
	return {
		kind: "forbidden",
		message: `This team's members are managed by your identity provider through the group "${group}". Change the group in your identity provider instead.`,
	};
}

/** The name of the group team `teamId` of org `orgId` follows, or null. */
async function managedTeamGroup(orgId: string, teamId: string): Promise<string | null> {
	const { teamsManagedBy } = await import("@/lib/queries/idp-managed");
	return (await teamsManagedBy(orgId, [teamId])).get(teamId)?.group ?? null;
}

/** Answers whether team `teamId` of org `orgId` has its roster managed by the identity provider. */
export type TeamManagedReader = (orgId: string, teamId: string) => Promise<boolean>;

/**
 * The enterprise module's answer through its identity group port; false when no module provides
 * the port. The loader is imported when first asked, not at module load, so this file's importers
 * (the roster routes and their tests) do not pull the enterprise loader in at import time.
 */
export async function teamManagedByIdp(orgId: string, teamId: string): Promise<boolean> {
	const { getIdentityGroupsPort } = await import("@/lib/enterprise");
	const port = getIdentityGroupsPort();
	if (!port) return false;
	return port.isTeamManaged({ organizationId: orgId, teamId });
}

/**
 * The stored role of `userId`'s ACTIVE membership in `orgId`, or null when there is none. A
 * suspended row holds no role here, as it holds no grant.
 */
export async function activeMembershipRole(userId: string, orgId: string): Promise<string | null> {
	const [row] = await getServiceDb()
		.select({ role: member.role })
		.from(member)
		.where(
			and(eq(member.userId, userId), eq(member.organizationId, orgId), eq(member.status, "active")),
		)
		.limit(1);
	return row?.role ?? null;
}

/** Whether a stored member role is an owner's, read as the PDP reads it; false for no membership. */
function isOwnerRole(role: string | null): boolean {
	return role !== null && toPdpRole(role) === "owner";
}

/** Whether team `teamId` exists and belongs to org `orgId`. */
async function teamInOrg(teamId: string, orgId: string): Promise<boolean> {
	const [row] = await getServiceDb()
		.select({ id: team.id })
		.from(team)
		.where(and(eq(team.id, teamId), eq(team.organizationId, orgId)))
		.limit(1);
	return row !== undefined;
}

/** The refusal for a caller who may not make `change` in `orgId`, or null when they may. */
async function callerRefusal(
	actorUserId: string,
	orgId: string,
	change: TeamRosterChange,
): Promise<TeamRosterRefusal | null> {
	const role = await activeMembershipRole(actorUserId, orgId);
	if (role !== null && membershipMayChangeTeamRoster(role, change)) return null;
	return { kind: "forbidden", message: ROLE_REFUSAL[change] };
}

/**
 * The plugin's uniqueness key for one person on one team: base64url (unpadded) of the SHA-256 of
 * the JSON array `[teamId, userId]`, byte-for-byte what better-auth's `computeTeamMembershipKey`
 * stores, so a row written here and one written by the plugin collide as they should.
 */
export function teamMembershipKey(teamId: string, userId: string): string {
	return createHash("sha256").update(JSON.stringify([teamId, userId])).digest("base64url");
}

/** Re-counts team `teamId`'s rows into `team.member_count`, inside the caller's transaction. */
async function recountMembers(tx: Tx, teamId: string): Promise<void> {
	const [{ n }] = await tx
		.select({ n: count() })
		.from(teamMember)
		.where(eq(teamMember.teamId, teamId));
	await tx.update(team).set({ memberCount: n }).where(eq(team.id, teamId));
}

/** The roster entry for user `userId`, read for the answer after a write. */
async function rosterEntry(userId: string): Promise<TeamRosterEntry | null> {
	const [row] = await getServiceDb()
		.select({ userId: user.id, email: user.email, name: user.name })
		.from(user)
		.where(eq(user.id, userId))
		.limit(1);
	return row ?? null;
}

/**
 * Who is on team `teamId` of org `orgId`, by email; null when the team is not that org's. A read, so
 * it asks only what the caller's PDP check (`member:view`) already asked.
 */
export async function listTeamMembership(
	orgId: string,
	teamId: string,
): Promise<TeamRosterEntry[] | null> {
	if (!(await teamInOrg(teamId, orgId))) return null;
	const rows = await getServiceDb()
		.select({ userId: user.id, email: user.email, name: user.name })
		.from(teamMember)
		.innerJoin(user, eq(teamMember.userId, user.id))
		.where(eq(teamMember.teamId, teamId))
		.orderBy(user.email);
	return rows;
}

/**
 * Puts `userId` on team `teamId`, after the checks in the file header (caller's role, the person's
 * active membership, the team's org, and that the identity provider does not manage the team).
 * Idempotent: someone already on the team answers `added: false` and nothing is written. The team
 * tuple is mirrored after the commit, either way — a repeat add is also how a tuple lost to a failed
 * mirror is put back.
 */
export async function addTeamMembership(
	req: TeamRosterRequest,
	sync: TeamRosterSync = getTupleSync(),
	managed: TeamManagedReader = teamManagedByIdp,
): Promise<TeamRosterOutcome<{ member: TeamRosterEntry; added: boolean }>> {
	const refused = await callerRefusal(req.actorUserId, req.orgId, "add");
	if (refused) return { ok: false, refusal: refused };
	const put = await putOnTeam(req.orgId, req.teamId, req.userId, sync, managed);
	if (!put.ok) return put;

	const entry = await rosterEntry(req.userId);
	if (!entry) return { ok: false, refusal: { kind: "invalid", message: "User not found." } };
	return { ok: true, value: { member: entry, added: put.value.added } };
}

/**
 * Puts `userId` on team `teamId` for the identity provider (lib/authz/member-lifecycle.ts): the
 * person's active membership and the team's org are checked as for a person's add; the caller's role
 * is not, because there is no calling person, and the managed-team refusal is not, because the
 * identity provider is what manages the team.
 */
export async function addTeamMemberAsSystem(
	orgId: string,
	teamId: string,
	userId: string,
	sync: TeamRosterSync = getTupleSync(),
): Promise<TeamRosterOutcome<{ added: boolean }>> {
	return putOnTeam(orgId, teamId, userId, sync, null);
}

/**
 * The checks and the write behind both adds: the person's active membership, the team's org, the
 * managed-team refusal when `managed` is given, then the row and its mirror.
 */
async function putOnTeam(
	orgId: string,
	teamId: string,
	userId: string,
	sync: TeamRosterSync,
	managed: TeamManagedReader | null,
): Promise<TeamRosterOutcome<{ added: boolean }>> {
	const role = await activeMembershipRole(userId, orgId);
	if (role === null) {
		return {
			ok: false,
			refusal: {
				kind: "invalid",
				message: "Only an active member of the organization can be added to a team.",
			},
		};
	}
	if (!(await teamInOrg(teamId, orgId))) return { ok: false, refusal: TEAM_NOT_FOUND };
	if (managed && (await managed(orgId, teamId)) && !isOwnerRole(role)) {
		return { ok: false, refusal: teamManagedByIdpRefusal(await managedTeamGroup(orgId, teamId)) };
	}

	const added = await getServiceDb().transaction(async (tx) => {
		// A row the plugin wrote before membership keys existed carries no key, so the pair is the
		// first question and the key only the race boundary.
		const [existing] = await tx
			.select({ id: teamMember.id })
			.from(teamMember)
			.where(and(eq(teamMember.teamId, teamId), eq(teamMember.userId, userId)))
			.limit(1);
		if (existing) return false;
		const inserted = await tx
			.insert(teamMember)
			.values({
				teamId,
				userId,
				membershipKey: teamMembershipKey(teamId, userId),
			})
			.onConflictDoNothing({ target: teamMember.membershipKey })
			.returning({ id: teamMember.id });
		await recountMembers(tx, teamId);
		return inserted.length > 0;
	});

	try {
		await sync.syncTeamMember(teamId, userId);
	} catch (err) {
		log.error("[authz] team member tuple sync failed", {
			err,
			team_id: teamId,
			user_id: userId,
		});
	}
	return { ok: true, value: { added } };
}

/**
 * Takes `userId` off team `teamId`, after the checks in the file header (caller's role, the team's
 * org, that the identity provider does not manage the team, the person being on the team). The
 * person's organization membership and role are untouched; what they lose is every grant that
 * reached them through this team. The team tuple is removed after the commit.
 */
export async function removeTeamMembership(
	req: TeamRosterRequest,
	sync: TeamRosterSync = getTupleSync(),
	managed: TeamManagedReader = teamManagedByIdp,
): Promise<TeamRosterOutcome<{ removed: true }>> {
	const refused = await callerRefusal(req.actorUserId, req.orgId, "remove");
	if (refused) return { ok: false, refusal: refused };
	return takeOffTeam(req.orgId, req.teamId, req.userId, sync, managed);
}

/**
 * Takes `userId` off team `teamId` for the identity provider (lib/authz/member-lifecycle.ts): the
 * team's org and the person being on the team are checked as for a person's removal; the caller's
 * role and the managed-team refusal are not (see {@link addTeamMemberAsSystem}).
 */
export async function removeTeamMemberAsSystem(
	orgId: string,
	teamId: string,
	userId: string,
	sync: TeamRosterSync = getTupleSync(),
): Promise<TeamRosterOutcome<{ removed: true }>> {
	return takeOffTeam(orgId, teamId, userId, sync, null);
}

/**
 * The checks and the write behind both removals: the team's org, the managed-team refusal when
 * `managed` is given, the person being on the team, then the delete and its mirror.
 */
async function takeOffTeam(
	orgId: string,
	teamId: string,
	userId: string,
	sync: TeamRosterSync,
	managed: TeamManagedReader | null,
): Promise<TeamRosterOutcome<{ removed: true }>> {
	if (!(await teamInOrg(teamId, orgId))) return { ok: false, refusal: TEAM_NOT_FOUND };
	// The role is read only for a managed team: an owner may leave it by hand (#8651 Q11).
	if (managed && (await managed(orgId, teamId)) && !isOwnerRole(await activeMembershipRole(userId, orgId))) {
		return { ok: false, refusal: teamManagedByIdpRefusal(await managedTeamGroup(orgId, teamId)) };
	}

	const removed = await getServiceDb().transaction(async (tx) => {
		const rows = await tx
			.delete(teamMember)
			.where(and(eq(teamMember.teamId, teamId), eq(teamMember.userId, userId)))
			.returning({ id: teamMember.id });
		if (rows.length > 0) await recountMembers(tx, teamId);
		return rows.length > 0;
	});
	if (!removed) {
		return {
			ok: false,
			refusal: { kind: "invalid", message: "That person is not on this team." },
		};
	}

	try {
		await sync.removeTeamMember(teamId, userId);
	} catch (err) {
		log.error("[authz] team member tuple removal failed", {
			err,
			team_id: teamId,
			user_id: userId,
		});
	}
	return { ok: true, value: { removed: true } };
}
