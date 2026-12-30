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
//                              or deleting a role deny grants use) never lifts a deny that reaches the
//                              actor (directly or through a team): a deny on a manager would otherwise
//                              be advisory. Any other such write is within the actor's own permissions
//                              on exactly what it gives back, measured WITHOUT the deny rows being
//                              removed (`actorHoldsAllKeysWithout`).
//
// An ACTIVE OWNER acting for themselves — a person signed in (`session`) or their CLI (`cli_session`),
// never an agent or a service token — passes both ceilings and the self-deny rule: the owner role is
// every key, so an owner may remove any deny in their org, one on themselves included, and there is
// always a way out of a deny. The bypass never widens a limited credential: the credential's scope
// ceiling still holds on every key (`keysWithinScopeCeiling`).
//   owner_target               Only an owner may deny or revoke a grant whose principal is, or includes,
//                              an active owner.
//   manager_lockout            No deny may take `member:manage_members` from the actor themselves, and
//                              none may leave the org with no active owner still able to manage members.
//
// A TEAM'S ROSTER is a grant write too when the team carries grants (`teamRosterRefusal`, called by the
// console's roster actions and the CLI's roster routes before lib/authz/team-membership.ts writes; the
// auth library's own roster endpoints are refused at app/api/auth/[...all]/route.ts):
//
//   · adding a person to a team gives them what the team's ALLOW grants confer, so it is held to the
//     ceiling on creating those grants directly (`roster_exceeds_privilege`: the actor holds every key);
//   · it also denies them what the team's DENY grants exclude, so it is held to `owner_target` and
//     `manager_lockout` as creating that deny on them would be;
//   · taking a person off a team that carries denies gives back what they excluded, so it is a restore,
//     held to `restore_exceeds_privilege` (never for the actor themselves; otherwise the actor's own
//     permissions on what comes back), with the owner exemption.
//
// DELETING a team (`teamDeleteRefusal`, lib/authz/team-delete.ts) revokes every grant it carries: only an
// owner does that when the team reaches an owner, and lifting its denies is a restore for all of its
// members at once, refused when one reaches the actor.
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
import { actorCanGrant, actorHoldsAllKeysWithout, keysWithinScopeCeiling } from "@/lib/authz/ceiling";
import { toPdpRole } from "@/lib/authz/org-access-control";
import {
	type GrantFacts,
	hasMembershipShape,
	isMembershipGrant,
	memberRoleGrantRoleId,
} from "@/lib/authz/membership-grant";
import { rolePermissionKeys } from "@/lib/authz/role-permissions";
import type { Actor, CredentialKind } from "@/lib/authz/types";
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
	| "manager_lockout"
	| "roster_exceeds_privilege";

/** The server sentence each refusal answers with (i18n/sentences, English and Bulgarian). */
export const ACCESS_GUARD_SENTENCE: Readonly<Record<AccessGuardCode, SentenceKey>> = {
	membership_grant: "accessMembershipGrant",
	membership_role_grant: "accessMembershipRoleGrant",
	deny_exceeds_privilege: "accessDenyExceedsPrivilege",
	restore_exceeds_privilege: "accessRestoreExceedsPrivilege",
	owner_target: "accessOwnerTarget",
	manager_lockout: "accessManagerLockout",
	roster_exceeds_privilege: "accessRosterExceedsPrivilege",
};

/** The HTTP status each refusal answers with on the CLI. */
const ACCESS_GUARD_STATUS: Readonly<Record<AccessGuardCode, number>> = {
	membership_grant: 409,
	membership_role_grant: 409,
	deny_exceeds_privilege: 403,
	restore_exceeds_privilege: 403,
	owner_target: 403,
	manager_lockout: 409,
	roster_exceeds_privilege: 403,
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
 * The credential kinds an owner's exemption from the deny and restore ceilings travels on: the person
 * in a browser, and the CLI they signed in. An agent (`agent_oauth`, `agent_in_app`) acts for the
 * owner but is not the owner deciding, and a service token's `userId` is only the profile that
 * minted it.
 */
const OWNER_BYPASS_CREDENTIALS: ReadonlySet<CredentialKind> = new Set<CredentialKind>(["session", "cli_session"]);

/** Whether `actor` is an owner acting as THEMSELVES — the exemption from the deny and restore ceilings. */
async function ownerActingForThemselves(actor: Actor): Promise<boolean> {
	if (!OWNER_BYPASS_CREDENTIALS.has(actor.credential)) return false;
	return actorIsOwner(actor);
}

/** The users any of `denies` reaches in `orgId` (directly, or as members of a team). */
async function usersReachedBy(
	orgId: string,
	denies: readonly { principalType: string; principalId: string }[],
): Promise<Set<string>> {
	const users = new Set<string>();
	for (const d of denies) {
		for (const u of await principalUsers(orgId, d.principalType, d.principalId)) users.add(u);
	}
	return users;
}

/**
 * The restore ceiling for lifting `denies`, which give back `keys`: an owner acting for themselves
 * within their credential's scope; nobody else when a lifted deny reaches them; otherwise the
 * actor's own permissions without the lifted rows.
 */
async function liftRefusal(
	actor: Actor,
	keys: readonly string[],
	denies: readonly { id?: string; principalType: string; principalId: string }[],
): Promise<AccessGuardCode | null> {
	if (await ownerActingForThemselves(actor)) {
		return (await keysWithinScopeCeiling(actor, keys)) ? null : "restore_exceeds_privilege";
	}
	if ((await usersReachedBy(actor.orgId, denies)).has(actor.userId)) return "restore_exceeds_privilege";
	const ids = denies.flatMap((d) => (d.id ? [d.id] : []));
	return (await actorHoldsAllKeysWithout(actor, keys, ids)) ? null : "restore_exceeds_privilege";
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
	const withinCeiling = (await ownerActingForThemselves(actor))
		? await keysWithinScopeCeiling(actor, await grantKeys(g.roleId, g.permissionKey))
		: await actorCanGrant(actor, g.roleId, g.permissionKey);
	if (!withinCeiling) return "deny_exceeds_privilege";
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
 * a deny's revoke gives back what it excluded, so it is refused when the deny reaches the actor and
 * otherwise held to the ceiling measured without `g` (an owner acting for themselves passes both); and
 * only an owner revokes a grant that reaches an owner.
 */
export async function grantRevokeRefusal(actor: Actor, g: GrantFacts): Promise<AccessGuardCode | null> {
	if (hasMembershipShape(g) && isMembershipGrant(g, await memberRoleGrantRoleId(actor.orgId, g.principalId))) {
		return "membership_grant";
	}
	if (g.effect === "deny") {
		const refused = await liftRefusal(actor, await grantKeys(g.roleId, g.permissionKey), [g]);
		if (refused !== null) return refused;
	}
	const targets = await principalUsers(actor.orgId, g.principalType, g.principalId);
	if (await targetsOwnerAsNonOwner(actor, targets)) return "owner_target";
	return null;
}

/**
 * Why `actor` may not give back `restoredKeys` (a role write classed `restore`), or null. `denies` are
 * the deny grants whose exclusion the write lifts: refused when one reaches the actor, otherwise
 * measured without them; an owner acting for themselves passes both.
 */
export async function restoreRefusal(
	actor: Actor,
	restoredKeys: readonly string[],
	denies: readonly { id: string; principalType: string; principalId: string }[],
): Promise<AccessGuardCode | null> {
	if (restoredKeys.length === 0) return null;
	return liftRefusal(actor, restoredKeys, denies);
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

/** The grants team `teamId` carries in `orgId`: each one's id, effect, keys, and whether it is org-wide. */
async function teamGrants(
	orgId: string,
	teamId: string,
): Promise<{ id: string; effect: "allow" | "deny"; keys: string[]; orgWide: boolean }[]> {
	const rows = await getServiceDb()
		.select({
			id: grants.id,
			effect: grants.effect,
			roleId: grants.role_id,
			permissionKey: grants.permission_key,
			resourceType: grants.resource_type,
		})
		.from(grants)
		.where(and(eq(grants.org_id, orgId), eq(grants.principal_type, "team"), eq(grants.principal_id, teamId)));
	const out: { id: string; effect: "allow" | "deny"; keys: string[]; orgWide: boolean }[] = [];
	for (const r of rows) {
		out.push({
			id: r.id,
			effect: r.effect === "deny" ? "deny" : "allow",
			keys: await grantKeys(r.roleId, r.permissionKey),
			orgWide: r.resourceType === "org",
		});
	}
	return out;
}

/** The distinct keys of `rows`. */
function keysOf(rows: readonly { keys: readonly string[] }[]): string[] {
	return [...new Set(rows.flatMap((r) => r.keys))];
}

/**
 * Why `actor` may not put `userId` on (`add`) or take them off (`remove`) team `teamId` of the actor's
 * org, or null (see the header). An add is held to the actor's own permissions on what the team's
 * allows confer, and to the owner target and the manager lockout of the denies it extends to `userId`;
 * a removal gives back what those denies excluded from `userId`, so it is refused when `userId` is the
 * actor and otherwise held to the actor's own permissions on those keys, with the owner exemption and
 * its credential scope ceiling. A team with no grants adds no rule.
 */
export async function teamRosterRefusal(
	actor: Actor,
	change: "add" | "remove",
	teamId: string,
	userId: string,
): Promise<AccessGuardCode | null> {
	const carried = await teamGrants(actor.orgId, teamId);
	const denies = carried.filter((g) => g.effect === "deny");
	if (change === "add") {
		const conferred = keysOf(carried.filter((g) => g.effect === "allow"));
		if (conferred.length > 0 && !(await actorHoldsAllKeysWithout(actor, conferred, []))) {
			return "roster_exceeds_privilege";
		}
		if (denies.length === 0) return null;
		if (await targetsOwnerAsNonOwner(actor, [userId])) return "owner_target";
		const deniesManaging = denies.some((d) => d.orgWide && d.keys.includes(MANAGE_MEMBERS_KEY));
		if (deniesManaging && (await locksOutManagers(actor, [userId]))) return "manager_lockout";
		return null;
	}
	const keys = keysOf(denies);
	if (keys.length === 0) return null;
	if (await ownerActingForThemselves(actor)) {
		return (await keysWithinScopeCeiling(actor, keys)) ? null : "restore_exceeds_privilege";
	}
	if (userId === actor.userId) return "restore_exceeds_privilege";
	return (await actorHoldsAllKeysWithout(actor, keys, [])) ? null : "restore_exceeds_privilege";
}

/**
 * Why `actor` may not delete team `teamId` of the actor's org, revoking every grant it carries, or null.
 * Only an owner revokes a grant that reaches an owner (`owner_target`); lifting the team's denies gives
 * back what they excluded from every member at once, so it is the restore rule over all of them: refused
 * when one reaches the actor, otherwise measured without those rows, with the owner exemption.
 */
export async function teamDeleteRefusal(actor: Actor, teamId: string): Promise<AccessGuardCode | null> {
	const carried = await teamGrants(actor.orgId, teamId);
	if (carried.length === 0) return null;
	const members = await principalUsers(actor.orgId, "team", teamId);
	if (await targetsOwnerAsNonOwner(actor, members)) return "owner_target";
	const denies = carried.filter((g) => g.effect === "deny");
	if (denies.length === 0) return null;
	return liftRefusal(
		actor,
		keysOf(denies),
		denies.map((d) => ({ id: d.id, principalType: "team", principalId: teamId })),
	);
}
