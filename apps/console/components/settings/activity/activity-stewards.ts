// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Who a reader of the Activity log can ask to export it or manage its streaming (2026-12-31 design,
// Δ4). A viewer used to see a Streaming section that said "ask an owner or admin" and an Export
// button disabled with a reason only a hover showed; naming the people is something she can act on.
//
// WHAT THE NAMES ARE, EXACTLY. The members whose BUILT-IN role is owner or admin: those two roles
// hold both `activity:export_activity` and `member:manage_members` (lib/authz/registry.ts,
// `BUILT_IN_ROLES`), the operator holds export but not member management, and a viewer neither. A
// custom role or a direct grant can give someone else either permission, and this list does not
// see that — it reads the member list's role, not the PDP. So the sentence names people who CAN,
// never claims they are the only ones. A PDP-backed "who holds this permission" read would close
// the gap; it does not exist yet.

/** The member fields this reads. */
export interface StewardCandidate {
	name: string | null;
	email: string;
	role: string;
}

/** The built-in roles that hold both export and member management. */
const STEWARD_ROLES: ReadonlySet<string> = new Set(["owner", "admin"]);

/**
 * The people to name, owners first then admins, each alphabetically, at most `max` of them, and how
 * many more hold those roles. A member is named by their name, else their email.
 */
export function activityStewards(
	members: readonly StewardCandidate[],
	max = 3,
): { names: string[]; more: number } {
	const rank = (role: string) => (role === "owner" ? 0 : 1);
	const label = (m: StewardCandidate) => m.name?.trim() || m.email;
	const stewards = members
		.filter((m) => STEWARD_ROLES.has(m.role))
		.sort((a, b) => rank(a.role) - rank(b.role) || label(a).localeCompare(label(b)));
	return { names: stewards.slice(0, max).map(label), more: Math.max(0, stewards.length - max) };
}
