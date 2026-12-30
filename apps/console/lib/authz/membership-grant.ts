// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A MEMBERSHIP grant is a user's org-wide allow of a built-in role: the row the member lifecycle
// writes for a member's role (`ensureMemberGrant`, lib/authz/grants.ts). The grants API never lists
// one for revoke nor revokes one (lib/authz/access-guards.ts); the Members flows change roles. One
// predicate, in TypeScript and in SQL, so the list and the refusal cannot disagree.

import { isNotNull, isNull, ne, notInArray, or, type SQL } from "drizzle-orm";
import { BUILTIN_ROLE_IDS } from "@/lib/authz/registry";
import { grants } from "@/lib/db/schema";

/** A grant row as the rules read it. */
export interface GrantFacts {
	principalType: string;
	principalId: string;
	effect: string;
	roleId: string | null;
	permissionKey: string | null;
	resourceType: string;
	resourceId: string | null;
}

/** The built-in roles' ids: a membership grant binds one of them. */
const BUILTIN_IDS: readonly string[] = Object.values(BUILTIN_ROLE_IDS);

/**
 * Whether `g` is a MEMBERSHIP grant: a user's org-wide allow of a built-in role, the row shape
 * `ensureMemberGrant` writes for a member's role. Pure; {@link NOT_MEMBERSHIP_GRANT} is the same
 * predicate in SQL.
 */
export function isMembershipGrant(g: GrantFacts): boolean {
	return (
		g.principalType === "user" &&
		g.resourceType === "org" &&
		g.resourceId === null &&
		g.effect === "allow" &&
		g.roleId !== null &&
		BUILTIN_IDS.includes(g.roleId)
	);
}

/** Every grant that is NOT a membership grant ({@link isMembershipGrant}), null-safe, over `grants`. */
export const NOT_MEMBERSHIP_GRANT: SQL | undefined = or(
	ne(grants.principal_type, "user"),
	ne(grants.resource_type, "org"),
	isNotNull(grants.resource_id),
	ne(grants.effect, "allow"),
	isNull(grants.role_id),
	notInArray(grants.role_id, [...BUILTIN_IDS]),
);

