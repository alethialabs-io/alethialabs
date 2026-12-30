// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The member lifecycle as the IDENTITY PROVIDER drives it (editions identity spec §5): SCIM
// provisioning (EDN-E7) and the group-mapping reconcile (EDN-E6) change memberships, team rosters
// and member roles through these six capabilities, injected into the enterprise module through
// `CoreContext.members` (lib/enterprise.ts). The rule they keep: ee writes Postgres through core,
// and core mirrors to OpenFGA through `TupleSync` — nothing here, and nothing in ee, writes a tuple
// directly.
//
// Each capability is the path a person's change already takes, with that path's refusals, minus
// the checks that are about the calling PERSON (their role, the PDP), because the caller here is
// the identity provider acting for an organization whose entitlement the enterprise module has
// already decided:
//
//   provisionMember     better-auth's add-member + the ee `afterAddMember` hook: the member row, the
//                       org-wide grant (`ensureMemberGrant`, mirrored as `syncMemberGrant`), seats,
//                       the activity record. Idempotent: an existing membership is left as it is.
//   setMemberSuspended  app/server/actions/members.ts `setMemberSuspended`: an owner is never
//                       suspended; suspending revokes every allow grant and keeps the denies
//                       (`suspendMemberGrants`, mirrored) and cancels the member's pending
//                       invitations; reactivating grants the role and writes the denies' tuples back.
//   removeMember        the CLI member DELETE: an owner is never removed; the member row, their
//                       team rows and pending invitations go in one transaction, then their grants.
//                       The global `user` row is never touched.
//   addTeamMember       lib/authz/team-membership.ts, without the caller's role and without the
//   removeTeamMember    managed-team refusal (the identity provider is what manages the team).
//   setMemberRole       better-auth's update-member-role + the ee hooks: `roleChangeOwnerRefusal`,
//                       then the role, the grant, seats and the activity record.
//
// OWNERS ARE IMMUNE (Q18) and NOBODY IS MADE AN OWNER (Q10): an owner is not suspended, removed or
// re-roled here, and no capability writes the owner role. Those refusals answer `conflict`, and the
// SCIM projection turns them into a 409 with the message as its `detail`.

import { and, eq } from "drizzle-orm";
import type { AlertEventContext } from "@/types/jsonb.types";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { recordActivity } from "@/lib/authz/activity";
import { roleChangeOwnerRefusal } from "@/lib/authz/active-owner";
import { ensureMemberGrant, revokeMemberGrant, suspendMemberGrants } from "@/lib/authz/grants";
import { cancelPendingInvitationsFrom, deleteOrgTeamMemberships } from "@/lib/authz/member-exit";
import { toPdpRole } from "@/lib/authz/org-access-control";
import {
	addTeamMemberAsSystem,
	removeTeamMemberAsSystem,
	type TeamRosterOutcome,
} from "@/lib/authz/team-membership";
import { syncOrgSeats } from "@/lib/billing/seats";
import { getServiceDb } from "@/lib/db";
import { member, organization, user } from "@/lib/db/schema";

/**
 * Why a lifecycle change was refused, with a sentence that is safe to show as it is.
 *
 * - `not-found`: the organization, the person, the membership or the team does not exist there.
 * - `invalid`: the change cannot apply (a role that maps to nothing, a person who is not an active
 *   member, a person who is not on the team).
 * - `conflict`: the change is refused by a rule of the organization (an owner is immune; nobody is
 *   made an owner; the org must keep an active owner).
 */
export interface MemberLifecycleRefusal {
	kind: "not-found" | "invalid" | "conflict";
	message: string;
}

/** What a lifecycle change answers: its result, or the refusal that stopped it before any write. */
export type MemberLifecycleOutcome<T> =
	| { ok: true; value: T }
	| { ok: false; refusal: MemberLifecycleRefusal };

/** The member and the organization every capability acts on, and why (recorded in the activity log). */
export interface MemberLifecycleTarget {
	orgId: string;
	userId: string;
	/** A sentence naming the identity provider's change, recorded beside it in the activity log. */
	reason: string;
}

/** The six member lifecycle capabilities the enterprise module receives as `CoreContext.members`. */
export interface MemberLifecycle {
	provisionMember(
		input: MemberLifecycleTarget & { role: string },
	): Promise<MemberLifecycleOutcome<{ memberId: string; created: boolean }>>;
	setMemberSuspended(
		input: MemberLifecycleTarget & { suspended: boolean },
	): Promise<MemberLifecycleOutcome<{ changed: boolean }>>;
	removeMember(input: MemberLifecycleTarget): Promise<MemberLifecycleOutcome<{ removed: true }>>;
	addTeamMember(
		input: MemberLifecycleTarget & { teamId: string },
	): Promise<MemberLifecycleOutcome<{ added: boolean }>>;
	removeTeamMember(
		input: MemberLifecycleTarget & { teamId: string },
	): Promise<MemberLifecycleOutcome<{ removed: boolean }>>;
	setMemberRole(
		input: MemberLifecycleTarget & { role: string },
	): Promise<MemberLifecycleOutcome<{ previousRole: string; changed: boolean }>>;
}

/** The refusal of any change to an owner (Q18). */
export const OWNER_IMMUNE_MESSAGE =
	"Owners are not changed by the identity provider. Change an owner in Alethia.";

/** The refusal of a role that would make someone an owner (Q10). */
export const NO_IDP_OWNER_MESSAGE = "The identity provider can't make anyone an owner.";

const MEMBER_NOT_FOUND: MemberLifecycleRefusal = { kind: "not-found", message: "Member not found." };

/** A refusal outcome. */
function refuse<T>(kind: MemberLifecycleRefusal["kind"], message: string): MemberLifecycleOutcome<T> {
	return { ok: false, refusal: { kind, message } };
}

/** Why `role` cannot be written by the identity provider, or null when it can. */
function roleRefusal(role: string): MemberLifecycleRefusal | null {
	const resolved = toPdpRole(role);
	if (resolved === null) {
		return { kind: "invalid", message: `The role "${role}" is not an organization role.` };
	}
	if (resolved === "owner") return { kind: "conflict", message: NO_IDP_OWNER_MESSAGE };
	return null;
}

/** The membership of `userId` in `orgId`, as the capabilities read it, or null when there is none. */
async function membershipOf(
	orgId: string,
	userId: string,
): Promise<{ id: string; role: string; status: string } | null> {
	const [row] = await getServiceDb()
		.select({ id: member.id, role: member.role, status: member.status })
		.from(member)
		.where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
		.limit(1);
	return row ?? null;
}

/** Whether `orgId` is a real organization (a personal scope has no `organization` row). */
async function organizationExists(orgId: string): Promise<boolean> {
	const [row] = await getServiceDb()
		.select({ id: organization.id })
		.from(organization)
		.where(eq(organization.id, orgId))
		.limit(1);
	return row !== undefined;
}

/** The email of user `userId`, or null when there is no such user. */
async function userEmail(userId: string): Promise<string | null> {
	const [row] = await getServiceDb()
		.select({ email: user.email })
		.from(user)
		.where(eq(user.id, userId))
		.limit(1);
	return row?.email ?? null;
}

/** Raises a `system.member.*` alert for the member, as the organization plugin's hooks do. */
function memberAlert(
	orgId: string,
	userId: string,
	event: string,
	title: string,
	severity: NonNullable<AlertEventContext["severity"]>,
): void {
	emitAlertEventSafe(orgId, event, {
		title,
		severity,
		actor_id: userId,
		resource_type: "member",
		resource_id: userId,
	});
}

/**
 * Gives `userId` a membership in `orgId` at `role`, as an add-member does: the row, the org-wide
 * grant, seats, the activity record and the `system.member.joined` alert. An existing membership
 * (active or not) is left exactly as it is and answers `created: false`: reactivating is
 * {@link setMemberSuspended}'s, and a role is {@link setMemberRole}'s.
 */
export async function provisionMember(
	input: MemberLifecycleTarget & { role: string },
): Promise<MemberLifecycleOutcome<{ memberId: string; created: boolean }>> {
	const refusal = roleRefusal(input.role);
	if (refusal) return { ok: false, refusal };
	if (!(await organizationExists(input.orgId))) return refuse("not-found", "Organization not found.");
	const email = await userEmail(input.userId);
	if (email === null) return refuse("not-found", "User not found.");

	const existing = await membershipOf(input.orgId, input.userId);
	if (existing) return { ok: true, value: { memberId: existing.id, created: false } };

	const [inserted] = await getServiceDb()
		.insert(member)
		.values({ organizationId: input.orgId, userId: input.userId, role: input.role })
		.onConflictDoNothing({ target: [member.organizationId, member.userId] })
		.returning({ id: member.id });
	if (!inserted) {
		// A concurrent provisioning of the same person won the unique index; theirs is the row.
		const raced = await membershipOf(input.orgId, input.userId);
		if (!raced) return refuse("invalid", "The membership could not be written.");
		return { ok: true, value: { memberId: raced.id, created: false } };
	}

	await ensureMemberGrant(input.orgId, input.userId, input.role);
	await syncOrgSeats(input.orgId);
	recordActivity(
		{ userId: input.userId, orgId: input.orgId },
		"join",
		{ type: "member", id: input.userId },
		{ reason: input.reason },
	);
	memberAlert(input.orgId, input.userId, "system.member.joined", `Member joined: ${email}`, "info");
	return { ok: true, value: { memberId: inserted.id, created: true } };
}

/**
 * Suspends or reactivates `userId`'s membership in `orgId`, as the members page does. An owner is
 * never suspended. Suspending revokes every grant the member holds in the org and cancels their
 * pending invitations; reactivating grants their stored role again. A membership already in the
 * asked-for state answers `changed: false` and writes nothing.
 */
export async function setMemberSuspended(
	input: MemberLifecycleTarget & { suspended: boolean },
): Promise<MemberLifecycleOutcome<{ changed: boolean }>> {
	const m = await membershipOf(input.orgId, input.userId);
	if (!m) return { ok: false, refusal: MEMBER_NOT_FOUND };
	if (input.suspended && toPdpRole(m.role) === "owner") {
		return refuse("conflict", "The owner can't be suspended.");
	}
	const wanted = input.suspended ? "suspended" : "active";
	if (m.status === wanted) return { ok: true, value: { changed: false } };

	const db = getServiceDb();
	await db
		.update(member)
		.set({ status: wanted })
		.where(and(eq(member.id, m.id), eq(member.organizationId, input.orgId)));
	if (input.suspended) {
		await suspendMemberGrants(input.orgId, input.userId);
		await cancelPendingInvitationsFrom(db, input.orgId, input.userId);
	} else {
		await ensureMemberGrant(input.orgId, input.userId, m.role);
	}
	recordActivity(
		{ userId: input.userId, orgId: input.orgId },
		input.suspended ? "suspend" : "reactivate",
		{ type: "member", id: input.userId },
		{ reason: input.reason },
	);
	return { ok: true, value: { changed: true } };
}

/**
 * Removes `userId`'s membership in `orgId`, as the CLI member DELETE does: an owner is never removed;
 * the member row, their rows in the org's teams and their pending invitations go in one
 * transaction; then every grant they held in the org is revoked, seats reconciled, and the removal
 * recorded. The person's `user` row and their other memberships are untouched.
 */
export async function removeMember(
	input: MemberLifecycleTarget,
): Promise<MemberLifecycleOutcome<{ removed: true }>> {
	const m = await membershipOf(input.orgId, input.userId);
	if (!m) return { ok: false, refusal: MEMBER_NOT_FOUND };
	if (toPdpRole(m.role) === "owner") return refuse("conflict", "The owner can't be removed.");

	await getServiceDb().transaction(async (tx) => {
		await tx.delete(member).where(eq(member.id, m.id));
		await deleteOrgTeamMemberships(tx, input.orgId, input.userId);
		await cancelPendingInvitationsFrom(tx, input.orgId, input.userId);
	});
	await revokeMemberGrant(input.orgId, input.userId);
	await syncOrgSeats(input.orgId);
	recordActivity(
		{ userId: input.userId, orgId: input.orgId },
		"remove",
		{ type: "member", id: input.userId },
		{ reason: input.reason },
	);
	memberAlert(
		input.orgId,
		input.userId,
		"system.member.removed",
		`Member removed: ${(await userEmail(input.userId)) ?? input.userId}`,
		"warning",
	);
	return { ok: true, value: { removed: true } };
}

/** A team roster outcome as a lifecycle outcome: `forbidden` cannot occur without a caller. */
function fromRoster<T>(outcome: TeamRosterOutcome<T>): MemberLifecycleOutcome<T> {
	if (outcome.ok) return outcome;
	const { kind, message } = outcome.refusal;
	return refuse(kind === "forbidden" ? "conflict" : kind, message);
}

/**
 * Puts `userId` on team `teamId` of `orgId` (lib/authz/team-membership.ts `addTeamMemberAsSystem`):
 * only an active member of the org, only a team of the org; the tuple `team:T#member@user:U` is
 * mirrored through `TupleSync`. Someone already on the team answers `added: false`.
 */
export async function addTeamMember(
	input: MemberLifecycleTarget & { teamId: string },
): Promise<MemberLifecycleOutcome<{ added: boolean }>> {
	const outcome = fromRoster(await addTeamMemberAsSystem(input.orgId, input.teamId, input.userId));
	if (outcome.ok && outcome.value.added) {
		recordActivity(
			{ userId: input.userId, orgId: input.orgId },
			"join",
			{ type: "team", id: input.teamId },
			{ reason: input.reason },
		);
	}
	return outcome;
}

/**
 * Takes `userId` off team `teamId` of `orgId` (`removeTeamMemberAsSystem`): only a team of the org,
 * only someone on it; the team tuple is removed through `TupleSync`. Someone not on the team answers
 * `removed: false` rather than a refusal, so a reconcile can apply a full roster idempotently.
 */
export async function removeTeamMember(
	input: MemberLifecycleTarget & { teamId: string },
): Promise<MemberLifecycleOutcome<{ removed: boolean }>> {
	const outcome = fromRoster(await removeTeamMemberAsSystem(input.orgId, input.teamId, input.userId));
	if (!outcome.ok) {
		return outcome.refusal.kind === "invalid"
			? { ok: true, value: { removed: false } }
			: outcome;
	}
	recordActivity(
		{ userId: input.userId, orgId: input.orgId },
		"leave",
		{ type: "team", id: input.teamId },
		{ reason: input.reason },
	);
	return { ok: true, value: { removed: true } };
}

/**
 * Sets `userId`'s member role in `orgId`, as an update-member-role does: never to owner, never for an
 * owner, never when `roleChangeOwnerRefusal` refuses it; then the role, the org-wide grant (which
 * `ensureMemberGrant` writes only for an active member), seats and the activity record. The same
 * role answers `changed: false` and writes nothing.
 */
export async function setMemberRole(
	input: MemberLifecycleTarget & { role: string },
): Promise<MemberLifecycleOutcome<{ previousRole: string; changed: boolean }>> {
	const refusal = roleRefusal(input.role);
	if (refusal) return { ok: false, refusal };
	const m = await membershipOf(input.orgId, input.userId);
	if (!m) return { ok: false, refusal: MEMBER_NOT_FOUND };
	if (toPdpRole(m.role) === "owner") return refuse("conflict", OWNER_IMMUNE_MESSAGE);
	if (m.role === input.role) return { ok: true, value: { previousRole: m.role, changed: false } };
	const ownerRefusal = await roleChangeOwnerRefusal(input.orgId, m.id, input.role);
	if (ownerRefusal) return refuse("conflict", ownerRefusal);

	await getServiceDb()
		.update(member)
		.set({ role: input.role })
		.where(and(eq(member.id, m.id), eq(member.organizationId, input.orgId)));
	await ensureMemberGrant(input.orgId, input.userId, input.role);
	await syncOrgSeats(input.orgId);
	recordActivity(
		{ userId: input.userId, orgId: input.orgId },
		"role_change",
		{ type: "member", id: input.userId },
		{ reason: input.reason },
	);
	return { ok: true, value: { previousRole: m.role, changed: true } };
}

/**
 * The email addresses of `orgId`'s ACTIVE owners (by `toPdpRole`, so `owner,admin` is one), the
 * people `CoreContext.emailOrgOwners` writes to.
 */
export async function activeOwnerEmails(orgId: string): Promise<string[]> {
	const rows = await getServiceDb()
		.select({ role: member.role, email: user.email })
		.from(member)
		.innerJoin(user, eq(member.userId, user.id))
		.where(and(eq(member.organizationId, orgId), eq(member.status, "active")));
	return rows.filter((row) => toPdpRole(row.role) === "owner").map((row) => row.email);
}

/** The six capabilities, as `CoreContext.members` carries them. */
export const memberLifecycle: MemberLifecycle = {
	provisionMember,
	setMemberSuspended,
	removeMember,
	addTeamMember,
	removeTeamMember,
	setMemberRole,
};
