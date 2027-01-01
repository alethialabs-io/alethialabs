"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The SYNCHRONOUS loading forms of three people & access routes (members, teams, access). SSO's
// lives with its page (`components/settings/sso/sso-skeleton.tsx`), under its real headings.
//
// Each `loading.tsx` used to be an `async` server component that awaited the actor to learn the
// plan before drawing anything — and an async `loading.tsx` is banned (decision CON-M4, RUBRIC
// rule 4): it is itself a suspension, so the route shows nothing while the skeleton that was meant
// to cover the wait waits. The gate the skeleton keys on now comes from the workspace store the org
// layout loads, read on the client:
//
//   · known (every navigation after the first in a session) — the exact shape the page will draw,
//     the list or the upsell, the manager's columns or the member's;
//   · not yet known (a hard load of this route) — the entitled shape, the one every org that can
//     use the page sees. An org without the plan sees that skeleton give way to its upsell; that one
//     case is the cost of drawing at once instead of waiting.

import { useEntitlement } from "@/components/settings/enterprise-gate";
import { PeopleListSkeleton, PeopleUpsellSkeleton } from "./people-skeleton";

/**
 * Members: the one toolbar row (search, Status, Role, then Invite on the right) and the
 * table — Member, Role, Teams, Status, Last active, plus the select and actions columns an org with
 * the `organizations` entitlement gets (the entitlement `members.gate` answers `canManage` from).
 */
export function MembersRouteSkeleton() {
	const organizations = useEntitlement("organizations");
	return <PeopleListSkeleton facets={2} columns={organizations === false ? 5 : 7} />;
}

/**
 * Teams: with the `teams` entitlement, the one toolbar row (search, Size, then Create team on the
 * right) and the table (Team, Members, the row menu); without it, the row with Create team alone and
 * the upsell's box (F021).
 */
export function TeamsRouteSkeleton() {
	const teams = useEntitlement("teams");
	return teams === false ? <PeopleUpsellSkeleton /> : <PeopleListSkeleton facets={1} columns={3} />;
}

/**
 * Access: with the `customRoles` entitlement, the inheritance note, the one toolbar row (search,
 * Scope, Effect, Roles, then Add grant on the right) and the table (Principal, Role, Scope,
 * Effective reach, Granted, the row menu); without it, the note and the upsell (F021).
 */
export function AccessRouteSkeleton() {
	const customRoles = useEntitlement("customRoles");
	return customRoles === false ? (
		<PeopleUpsellSkeleton lead toolbar={false} />
	) : (
		<PeopleListSkeleton lead facets={3} columns={6} />
	);
}
