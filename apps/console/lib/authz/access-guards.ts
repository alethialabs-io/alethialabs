// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The TARGET rules for writes to an organization's grants and custom roles, on every plan and in every
// edition. lib/authz/access-write.ts decides which writes need the `customRoles` feature; this file
// decides which writes nobody may make whatever their plan, because they act above the actor's own
// rank or leave the organization without anyone able to manage its members. One module, called by the
// console actions (app/server/actions/grants.ts, lib/authz/custom-role-authoring.ts) and the CLI
// routes (app/api/cli/grants/**, app/api/cli/roles/** through the same authoring path), so the console
// and the CLI refuse the same writes with the same sentences.
//
//   membership_grant           A member's role grant — the org-wide allow of the built-in role their
//                              membership currently resolves to, which the member lifecycle writes
//                              (`ensureMemberGrant`, lib/authz/membership-grant.ts) — is never listed
//                              for revoke or revoked through the grants API. Role changes and removals
//                              go through the Members flows, which keep the last active owner.
//   membership_role_grant      The grants API creates no NEW row of that shape (a user's org-wide allow
//                              of a built-in role): an org-wide built-in role is set on Members. A
//                              stored row of the shape that is not the member's current role grant
//                              stays listed and revocable.
//   deny_exceeds_privilege     A deny is within the actor's own permissions: you may deny only what
//                              you could grant (`actorCanGrant`).
//   restore_exceeds_privilege  A write that gives back what a deny excluded (revoking a deny, shrinking
//                              or deleting a role deny grants use) is within the actor's own
//                              permissions on exactly what it gives back, measured WITHOUT the deny
//                              rows being removed (`actorHoldsAllKeysWithout`), so a deny on the actor
//                              themselves does not count against taking it back.
//
// An ACTIVE OWNER acting for themselves passes both ceilings: the owner role is every key, so an owner
// may remove any deny in their org — one on themselves, or one an admin placed earlier — and there is
// always a way out of a deny.
//   owner_target               Only an owner may deny or revoke a grant whose principal is, or includes,
//                              an active owner.
//   manager_lockout            No deny may take `member:manage_members` from the actor themselves, and
//                              none may leave the org with no active owner still able to manage members.
//
// "Still able to manage members" is read from the grants, not simulated through the PDP: an active
// owner holds `member:manage_members` through their membership grant, which the grants API can no
// longer revoke, so an owner keeps it unless an ORG-WIDE deny that includes the key reaches them
// (directly or through a team). Admins with the permission are not counted, which errs towards
// refusing. Deny grants scoped to one resource are not counted either: `member:manage_members` is
// checked at org scope (`authorize("manage_members", { type: "member" })`).
//
// Each check is a read before the caller's write, not a lock: two managers denying each other at the
// same instant can both pass it, as with the last-owner rule in lib/authz/active-owner.ts.

import { and, eq, inArray, or } from "drizzle-orm";
import { ActionRefusal } from "@/lib/actions/result";
import { personalIdentityAuthor } from "@/lib/authz/actor-credential";
import { actorCanGrant, actorHoldsAllKeysWithout } from "@/lib/authz/ceiling";
import { toPdpRole } from "@/lib/authz/org-access-control";
import {
	type GrantFacts,
	hasMembershipShape,
	isMembershipGrant,
	memberRoleGrantRoleId,
} from "@/lib/authz/membership-grant";
import { rolePermissionKeys } from "@/lib/authz/role-permissions";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { grants, member, rolePermission, team, teamMember } from "@/lib/db/schema";
import { type SentenceKey, sentence } from "@/i18n/sentences";

/** The permission whose loss locks an organization out of its own access management. */
export const MANAGE_MEMBERS_KEY = "member:manage_members";

/** Why a write to the access model is refused whatever the plan. */
export type AccessGuardCode =
	| "membership_grant"
	| "membership_role_grant"
	| "deny_exceeds_privilege"
	| "restore_exceeds_privilege"
	| "owner_target"
	| "manager_lockout";

/** The server sentence each refusal answers with (i18n/sentences, English and Bulgarian). */
export const ACCESS_GUARD_SENTENCE: Readonly<Record<AccessGuardCode, SentenceKey>> = {
	membership_grant: "accessMembershipGrant",
	membership_role_grant: "accessMembershipRoleGrant",
	deny_exceeds_privilege: "accessDenyExceedsPrivilege",
	restore_exceeds_privilege: "accessRestoreExceedsPrivilege",
	owner_target: "accessOwnerTarget",
	manager_lockout: "accessManagerLockout",
};

/** The HTTP status each refusal answers with on the CLI. */
const ACCESS_GUARD_STATUS: Readonly<Record<AccessGuardCode, number>> = {
	membership_grant: 409,
	membership_role_grant: 409,
	deny_exceeds_privilege: 403,
	restore_exceeds_privilege: 403,
	owner_target: 403,
	manager_lockout: 409,
};

/** The console's answer to `code`: a `conflict` refusal carrying the sentence and the code. */
export function accessGuardRefusal(code: AccessGuardCode): ActionRefusal {
	return new ActionRefusal("conflict", sentence(ACCESS_GUARD_SENTENCE[code]), undefined, code);
}

/** Whether `code` (an `ActionRefusal`'s domain code) names one of these refusals. */
export function isAccessGuardCode(code: string | undefined): code is AccessGuardCode {
	return code !== undefined && Object.hasOwn(ACCESS_GUARD_SENTENCE, code);
}

/** The CLI's answer to `code`: its status and its body, the same sentence the console says. */
export function accessGuardHttp(code: AccessGuardCode): {
	status: number;
	body: { error: string; reason: AccessGuardCode };
} {
	return {
		status: ACCESS_GUARD_STATUS[code],
		body: { error: sentence(ACCESS_GUARD_SENTENCE[code]), reason: code },
	};
}

/** The permission keys a grant confers or excludes: its role's bundle, or its one key. */
async function grantKeys(roleId: string | null, permissionKey: string | null): Promise<string[]> {
	if (roleId) return rolePermissionKeys(roleId);
	return permissionKey ? [permissionKey] : [];
}

/** The users a principal reaches in `orgId`: the user, or the members of the org's team. */
async function principalUsers(orgId: string, principalType: string, principalId: string): Promise<string[]> {
	if (principalType === "user") return [principalId];
	const rows = await getServiceDb()
		.select({ userId: teamMember.userId })
		.from(teamMember)
		.innerJoin(team, eq(team.id, teamMember.teamId))
		.where(and(eq(teamMember.teamId, principalId), eq(team.organizationId, orgId)));
	return rows.map((r) => r.userId);
}

/** The user ids of the org's ACTIVE owners, read the way the PDP reads a member role (`toPdpRole`). */
async function activeOwners(orgId: string): Promise<string[]> {
	const rows = await getServiceDb()
		.select({ userId: member.userId, role: member.role, status: member.status })
		.from(member)
		.where(eq(member.organizationId, orgId));
	return rows.filter((m) => m.status === "active" && toPdpRole(m.role) === "owner").map((m) => m.userId);
}

/** Whether `actor` is an owner of its org: an active owner, or the holder of a personal scope. */
async function actorIsOwner(actor: Actor): Promise<boolean> {
	if (actor.orgId === actor.userId) return true;
	return (await activeOwners(actor.orgId)).includes(actor.userId);
}

/**
 * Whether `actor` is an owner acting as THEMSELVES — the exemption from the deny and restore
 * ceilings. A service token's `userId` is the profile that minted it, not a person present, so it
 * does not carry its minter's ownership here (`personalIdentityAuthor`).
 */
async function ownerActingForThemselves(actor: Actor): Promise<boolean> {
	if (personalIdentityAuthor(actor) !== actor.userId) return false;
	return actorIsOwner(actor);
}

/**
 * The users an existing ORG-WIDE deny already keeps from `member:manage_members` in `orgId` — a deny
 * of the key itself, or of a role that holds it.
 */
async function managersAlreadyDenied(orgId: string): Promise<Set<string>> {
	const db = getServiceDb();
	const rolesWithKey = db
		.select({ roleId: rolePermission.role_id })
		.from(rolePermission)
		.where(eq(rolePermission.permission_key, MANAGE_MEMBERS_KEY));
	const denies = await db
		.select({ principalType: grants.principal_type, principalId: grants.principal_id })
		.from(grants)
		.where(
			and(
				eq(grants.org_id, orgId),
				eq(grants.effect, "deny"),
				eq(grants.resource_type, "org"),
				or(eq(grants.permission_key, MANAGE_MEMBERS_KEY), inArray(grants.role_id, rolesWithKey)),
			),
		);
	const users = new Set<string>();
	for (const d of denies) {
		for (const u of await principalUsers(orgId, d.principalType, d.principalId)) users.add(u);
	}
	return users;
}

/**
 * Whether denying `member:manage_members` to `targets` (org-wide) takes it from `actor` or leaves the
 * org with no active owner who keeps it. The shared test behind every `manager_lockout`.
 */
async function locksOutManagers(actor: Actor, targets: readonly string[]): Promise<boolean> {
	if (targets.length === 0) return false;
	if (targets.includes(actor.userId)) return true;
	if (actor.orgId === actor.userId) return false; // a personal scope has no other manager to lose
	const denied = await managersAlreadyDenied(actor.orgId);
	for (const t of targets) denied.add(t);
	// An org with no active owner has nobody this rule can count on, so the deny is refused: the rule
	// errs towards refusing (see the header).
	return (await activeOwners(actor.orgId)).every((owner) => denied.has(owner));
}

/** Whether `targets` include an active owner while `actor` is not one. */
async function targetsOwnerAsNonOwner(actor: Actor, targets: readonly string[]): Promise<boolean> {
	const owners = await activeOwners(actor.orgId);
	if (!targets.some((t) => owners.includes(t))) return false;
	return !(await actorIsOwner(actor));
}

/**
 * Why `actor` may not create grant `g`, or null. An ALLOW is refused here only for the shape of a
 * member's role grant (`membership_role_grant`); it keeps the surfaces' own checks (the ceiling, the
 * active-membership rule). A DENY is held to the ceiling on what it denies (an owner acting for
 * themselves passes it), the owner target, and the manager lockout.
 */
export async function grantCreateRefusal(actor: Actor, g: GrantFacts): Promise<AccessGuardCode | null> {
	if (g.effect !== "deny") return hasMembershipShape(g) ? "membership_role_grant" : null;
	if (!(await ownerActingForThemselves(actor)) && !(await actorCanGrant(actor, g.roleId, g.permissionKey))) {
		return "deny_exceeds_privilege";
	}
	const targets = await principalUsers(actor.orgId, g.principalType, g.principalId);
	if (await targetsOwnerAsNonOwner(actor, targets)) return "owner_target";
	if (
		g.resourceType === "org" &&
		(await grantKeys(g.roleId, g.permissionKey)).includes(MANAGE_MEMBERS_KEY) &&
		(await locksOutManagers(actor, targets))
	) {
		return "manager_lockout";
	}
	return null;
}

/**
 * Why `actor` may not revoke stored grant `g`, or null: the member's role grant is never revoked here;
 * a deny's revoke gives back what it excluded and so is held to the ceiling, measured without `g`
 * itself (an owner acting for themselves passes it); and only an owner revokes a grant that reaches an
 * owner.
 */
export async function grantRevokeRefusal(actor: Actor, g: GrantFacts): Promise<AccessGuardCode | null> {
	if (hasMembershipShape(g) && isMembershipGrant(g, await memberRoleGrantRoleId(actor.orgId, g.principalId))) {
		return "membership_grant";
	}
	if (g.effect === "deny" && !(await ownerActingForThemselves(actor))) {
		const keys = await grantKeys(g.roleId, g.permissionKey);
		if (!(await actorHoldsAllKeysWithout(actor, keys, g.id ? [g.id] : []))) return "restore_exceeds_privilege";
	}
	const targets = await principalUsers(actor.orgId, g.principalType, g.principalId);
	if (await targetsOwnerAsNonOwner(actor, targets)) return "owner_target";
	return null;
}

/**
 * Why `actor` may not give back `restoredKeys` (a role write classed `restore`), or null. Measured
 * without `denyGrantIds`, the deny grants whose exclusion the write lifts; an owner acting for
 * themselves passes it.
 */
export async function restoreRefusal(
	actor: Actor,
	restoredKeys: readonly string[],
	denyGrantIds: readonly string[],
): Promise<AccessGuardCode | null> {
	if (restoredKeys.length === 0) return null;
	if (await ownerActingForThemselves(actor)) return null;
	return (await actorHoldsAllKeysWithout(actor, restoredKeys, denyGrantIds)) ? null : "restore_exceeds_privilege";
}

/** The deny grants in `orgId` that use role `roleId`: their principals and whether each is org-wide. */
export async function denyGrantsUsingRole(
	orgId: string,
	roleId: string,
): Promise<{ id: string; principalType: string; principalId: string; orgWide: boolean }[]> {
	const rows = await getServiceDb()
		.select({
			id: grants.id,
			principalType: grants.principal_type,
			principalId: grants.principal_id,
			resourceType: grants.resource_type,
		})
		.from(grants)
		.where(and(eq(grants.org_id, orgId), eq(grants.role_id, roleId), eq(grants.effect, "deny")));
	return rows.map((r) => ({
		id: r.id,
		principalType: r.principalType,
		principalId: r.principalId,
		orgWide: r.resourceType === "org",
	}));
}

/**
 * Why `actor` may not ADD `addedKeys` to role `roleId`, or null. Adding a key to a role that deny
 * grants use denies that key to their principals, so it is held to the same owner-target and
 * manager-lockout rules as creating those denies.
 */
export async function roleWidenRefusal(
	actor: Actor,
	roleId: string,
	addedKeys: readonly string[],
): Promise<AccessGuardCode | null> {
	if (addedKeys.length === 0) return null;
	const denies = await denyGrantsUsingRole(actor.orgId, roleId);
	if (denies.length === 0) return null;
	const reached = new Set<string>();
	const reachedOrgWide = new Set<string>();
	for (const d of denies) {
		for (const u of await principalUsers(actor.orgId, d.principalType, d.principalId)) {
			reached.add(u);
			if (d.orgWide) reachedOrgWide.add(u);
		}
	}
	if (await targetsOwnerAsNonOwner(actor, [...reached])) return "owner_target";
	if (addedKeys.includes(MANAGE_MEMBERS_KEY) && (await locksOutManagers(actor, [...reachedOrgWide]))) {
		return "manager_lockout";
	}
	return null;
}
