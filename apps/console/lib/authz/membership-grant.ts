// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A member's ROLE GRANT is the one row the Members flows own: the user's org-wide allow of the
// built-in role their membership currently resolves to (`member.role` through `toPdpRole`), the row
// `ensureMemberGrant` (lib/authz/grants.ts) writes. The grants API never lists that row for revoke
// nor revokes it (lib/authz/access-guards.ts), and never creates another row of the same SHAPE (a
// user's org-wide allow of a built-in role): an org-wide built-in role is set on the Members page.
//
// Any OTHER row of that shape — one the grants API created before it refused them, for a role that
// is not the member's current one — is an ordinary grant: listed, and revocable.
//
// One predicate, in TypeScript ({@link isMembershipGrant} over {@link memberRoleGrantRoleId}) and in
// SQL ({@link NOT_MEMBERSHIP_GRANT}), both derived from the same role tables
// (`ORG_ROLES`, `storedRolesFor`), so the list and the refusal cannot disagree.

import { and, eq, isNotNull, isNull, ne, or, type SQL, sql } from "drizzle-orm";
import { ORG_ROLES, storedRolesFor, toPdpRole } from "@/lib/authz/org-access-control";
import { BUILTIN_ROLE_IDS } from "@/lib/authz/registry";
import { getServiceDb } from "@/lib/db";
import { grants, member } from "@/lib/db/schema";

/** A grant row as the rules read it. `id` is the stored row's, when there is one. */
export interface GrantFacts {
	id?: string;
	principalType: string;
	principalId: string;
	effect: string;
	roleId: string | null;
	permissionKey: string | null;
	resourceType: string;
	resourceId: string | null;
}

/** The built-in roles' ids. */
const BUILTIN_IDS: readonly string[] = Object.values(BUILTIN_ROLE_IDS);

/**
 * Whether `g` has the SHAPE of a member's role grant: a user's org-wide allow of a built-in role.
 * The grants API refuses to create one; whether a stored one IS the member's role grant is
 * {@link isMembershipGrant}.
 */
export function hasMembershipShape(g: GrantFacts): boolean {
	return (
		g.principalType === "user" &&
		g.resourceType === "org" &&
		g.resourceId === null &&
		g.effect === "allow" &&
		g.roleId !== null &&
		BUILTIN_IDS.includes(g.roleId)
	);
}

/**
 * Whether `g` is the member's role grant: the membership shape, for exactly the built-in role
 * `currentRoleId` (what {@link memberRoleGrantRoleId} answers for its principal). Pure.
 */
export function isMembershipGrant(g: GrantFacts, currentRoleId: string | null): boolean {
	return hasMembershipShape(g) && currentRoleId !== null && g.roleId === currentRoleId;
}

/**
 * The built-in role id `userId`'s membership of `orgId` resolves to: the owner role in a personal
 * scope (org id = user id, which has no member row), the role of their member row otherwise, and
 * null for a user with no member row or a role that resolves to none.
 */
export async function memberRoleGrantRoleId(orgId: string, userId: string): Promise<string | null> {
	if (orgId === userId) return BUILTIN_ROLE_IDS.owner;
	const rows = await getServiceDb()
		.select({ userId: member.userId, role: member.role })
		.from(member)
		.where(and(eq(member.organizationId, orgId), eq(member.userId, userId)));
	const row = rows.find((r) => r.userId === userId);
	const resolved = row ? toPdpRole(row.role) : null;
	return resolved ? BUILTIN_ROLE_IDS[resolved] : null;
}

/**
 * `toPdpRole` in SQL, over a member row aliased `m`: the rank of the most privileged role among the
 * comma-joined spellings of `m.role` (ORG_ROLES order), mapped to that role's built-in id.
 */
function memberRoleIdSql(): SQL {
	const ranks = ORG_ROLES.flatMap((role, rank) =>
		storedRolesFor(role).map((spelling) => sql`when ${spelling}::text then ${sql.raw(String(rank))}`),
	);
	const best = sql`(select min(case trim(p) ${sql.join(ranks, sql` `)} end) from unnest(string_to_array(m.role, ',')) as p)`;
	const ids = ORG_ROLES.map((role, rank) => sql`when ${sql.raw(String(rank))} then ${BUILTIN_ROLE_IDS[role]}::uuid`);
	return sql`(case ${best} ${sql.join(ids, sql` `)} end)`;
}

/**
 * Every grant that is NOT a member's role grant ({@link isMembershipGrant}), null-safe, over `grants`.
 * The role grant is matched against the member row's CURRENT role, so another org-wide built-in role
 * allow of the same user stays in.
 */
export const NOT_MEMBERSHIP_GRANT: SQL | undefined = or(
	ne(grants.principal_type, "user"),
	ne(grants.resource_type, "org"),
	isNotNull(grants.resource_id),
	ne(grants.effect, "allow"),
	isNull(grants.role_id),
	sql`not (
		exists (
			select 1 from member m
			where m.organization_id = ${grants.org_id} and m.user_id = ${grants.principal_id}
			  and ${grants.role_id} = ${memberRoleIdSql()}
		)
		or (${grants.org_id} = ${grants.principal_id} and ${grants.role_id} = ${BUILTIN_ROLE_IDS.owner}::uuid)
	)`,
);
