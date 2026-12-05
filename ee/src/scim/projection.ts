// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// SCIM to tenancy (editions identity spec §5): what a provisioned identity's state means for their
// membership of the organization, applied through core's member lifecycle (`CoreContext.members`).
//
//   any active source       → a member: `provisionMember(org, user, 'member')`, or reactivated
//   only inactive sources   → suspended (`setMemberSuspended`), which revokes their grants
//   no source (DELETE)      → the membership removed (`removeMember`); the `user` row never is
//
// After a suspension or removal the person's sessions are revoked, but only when they hold no
// other active membership outside their personal scope (Q17): a deprovisioning in one company does
// not sign someone out of another.
//
// WHY THIS RUNS AFTER THE PLUGIN COMMITS, not inside its `projection` callback. The plugin calls
// `projection.reconcileUser` inside its own transaction, and core's member lifecycle writes on a
// different connection. A new user's row is not committed yet, so the member row's foreign key
// would wait on the plugin's transaction while the plugin waits on the callback. So the plugin is
// given no projection, and this module's after-hook (./plugin) projects the committed state of
// the identity the request changed. Two consequences, both intended:
//
//   * decommissioning a connection does not touch memberships: the people stay members, managed by
//     hand from then on, instead of being removed by a disconnect;
//   * the refusals that must reach the identity provider as a SCIM error are decided BEFORE the
//     plugin writes: the owner-immunity 409 (./plugin's before-hook) and the lapse and
//     verified-domain refusals of a new identity (./identity).
//
// Lapse (Q20): an organization without the `scim` entitlement keeps deprovisioning; a projection
// that would give access (a new membership, a reactivation) is skipped and logged.

import { sql } from "drizzle-orm";
import type { CoreContext } from "@/lib/enterprise";
import { bool, int, type ScimQueryRunner, str } from "./rows";

/** The member role SCIM provisions (Q10: the identity provider never makes an owner). */
export const SCIM_PROVISIONED_ROLE = "member";

/** Whether a stored member role is, or includes, `owner` (better-auth stores a comma list). */
export function isOwnerRole(role: string): boolean {
	return role
		.split(",")
		.map((part) => part.trim())
		.includes("owner");
}

/** What the identity's sources in one organization say. */
export type DesiredMembership = "active" | "inactive" | "none";

/**
 * The membership the identity's SCIM sources in the organization ask for: `active` when any source
 * is active, `inactive` when every source is, `none` when no source remains. A source on a
 * decommissioned connection does not count.
 */
export async function desiredMembership(
	db: ScimQueryRunner,
	organizationId: string,
	userId: string,
): Promise<DesiredMembership> {
	const rows = await db.execute(sql`
		select su.active
		  from scim_user su
		  join scim_connection_binding b
		    on b.connection_id = su.connection_id and b.provisioning_domain_id = su.provisioning_domain_id
		 where su.provisioning_domain_id = ${organizationId}
		   and su.user_id = ${userId}::uuid
		   and b.decommission_status = 'active'
	`);
	if (rows.length === 0) return "none";
	return rows.some((row) => bool(row, "active", "scim sources")) ? "active" : "inactive";
}

/** The person's member row in the organization, or null. */
export async function membershipOf(
	db: ScimQueryRunner,
	organizationId: string,
	userId: string,
): Promise<{ role: string; status: string } | null> {
	const rows = await db.execute(sql`
		select role, status from member
		 where organization_id = ${organizationId}::uuid and user_id = ${userId}::uuid
		 limit 1
	`);
	const row: unknown = rows[0];
	if (row === undefined) return null;
	return { role: str(row, "role", "membership"), status: str(row, "status", "membership") };
}

/**
 * How many memberships the person holds outside their personal scope (whose id is their own).
 * `activeOnly` counts the active ones; `excludeOrganizationId` leaves one organization out.
 *
 * An organization the person OWNS ALONE (no other member) is not counted either. That is the
 * primary organization sign-up creates for every new account, and counting it would mean nobody
 * ever has "no other membership": a deprovisioned person's sessions would never be revoked (Q17),
 * and SCIM would never keep their name in step. Like an Enterprise Managed User, whose identity
 * provider owns the account, an organization nobody else is in is not another tenant's interest.
 * The rule reads the rows as they are, so the primary organizations created before SCIM stopped
 * creating them are covered too.
 */
export async function nonPersonalMemberships(
	db: ScimQueryRunner,
	userId: string,
	options: { activeOnly: boolean; excludeOrganizationId?: string },
): Promise<number> {
	const rows = await db.execute(sql`
		select count(*)::int as n from member m
		 where m.user_id = ${userId}::uuid
		   and m.organization_id <> ${userId}::uuid
		   ${options.activeOnly ? sql`and m.status = 'active'` : sql``}
		   ${options.excludeOrganizationId ? sql`and m.organization_id <> ${options.excludeOrganizationId}::uuid` : sql``}
		   and not (
		     'owner' = any(string_to_array(replace(m.role, ' ', ''), ','))
		     and not exists (
		       select 1 from member o
		        where o.organization_id = m.organization_id and o.user_id <> m.user_id
		     )
		   )
	`);
	return rows[0] === undefined ? 0 : int(rows[0], "n", "memberships");
}

/**
 * Revokes every session of the person when they hold no other active membership outside their
 * personal scope (Q17). Answers how many sessions were revoked.
 */
export async function revokeSessionsWithoutOtherMembership(
	db: ScimQueryRunner,
	organizationId: string,
	userId: string,
): Promise<number> {
	const others = await nonPersonalMemberships(db, userId, { activeOnly: true, excludeOrganizationId: organizationId });
	if (others > 0) return 0;
	const rows = await db.execute(sql`delete from session where user_id = ${userId}::uuid returning id`);
	return rows.length;
}

/** What projecting one identity did. */
export type ProjectionOutcome =
	| "provisioned"
	| "reactivated"
	| "unchanged"
	| "suspended"
	| "removed"
	| "skipped-lapsed"
	| "refused";

/** What a projection needs: the database, core's member lifecycle and the entitlement question. */
export interface ProjectionDeps {
	db: ScimQueryRunner;
	members: CoreContext["members"];
	scimEntitled: (organizationId: string) => Promise<boolean>;
}

/**
 * Applies the committed SCIM state of `userId` in `organizationId` to their membership (see the
 * file header). A refusal of the member lifecycle (an owner, say) is logged and answered
 * `refused`; nothing here throws for one.
 */
export async function projectScimIdentity(
	deps: ProjectionDeps,
	organizationId: string,
	userId: string,
): Promise<ProjectionOutcome> {
	const desired = await desiredMembership(deps.db, organizationId, userId);
	const current = await membershipOf(deps.db, organizationId, userId);
	const target = { orgId: organizationId, userId };

	if (desired === "active") {
		if (current !== null && current.status === "active") return "unchanged";
		if (!(await deps.scimEntitled(organizationId))) {
			console.warn(
				`[scim] org ${organizationId} has no scim entitlement — not giving user ${userId} access; deprovisioning still applies.`,
			);
			return "skipped-lapsed";
		}
		if (current === null) {
			const outcome = await deps.members.provisionMember({
				...target,
				role: SCIM_PROVISIONED_ROLE,
				reason: "Provisioned by the organization's identity provider (SCIM).",
			});
			return logged(outcome, "provisioned", target);
		}
		const outcome = await deps.members.setMemberSuspended({
			...target,
			suspended: false,
			reason: "Reactivated by the organization's identity provider (SCIM).",
		});
		return logged(outcome, "reactivated", target);
	}

	if (current === null) return "unchanged";
	const outcome =
		desired === "inactive"
			? await deps.members.setMemberSuspended({
					...target,
					suspended: true,
					reason: "Deactivated by the organization's identity provider (SCIM).",
				})
			: await deps.members.removeMember({
					...target,
					reason: "Deleted by the organization's identity provider (SCIM).",
				});
	const result = logged(outcome, desired === "inactive" ? "suspended" : "removed", target);
	if (result !== "refused") await revokeSessionsWithoutOtherMembership(deps.db, organizationId, userId);
	return result;
}

/** A lifecycle outcome as a projection outcome, logging a refusal. */
function logged(
	outcome: { ok: true } | { ok: false; refusal: { kind: string; message: string } },
	done: ProjectionOutcome,
	target: { orgId: string; userId: string },
): ProjectionOutcome {
	if (outcome.ok) return done;
	console.warn(
		`[scim] could not apply "${done}" to user ${target.userId} in org ${target.orgId}: ${outcome.refusal.message}`,
	);
	return "refused";
}
