// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Pure filter plumbing for Settings · Members — the console filter standard's "normalize" step
// (lib/query/README.md → "Server-side filters").
//
// The deviation this file used to record — members and invitations fetched once under
// `qk.members(org)` and narrowed HERE, because `getMembers()` took no query — is closed
// (#4890). The members page read (`members.page`, formerly `getMembersPage(q)`) narrows both record kinds in SQL and counts the status, role and
// team facets over the org's unfiltered universe, so `filterMembers` and `membersFacetCounts`
// are gone and this module is the normalize step and nothing else.
//
// It is also what the members ROUTE imports to prefetch a pasted filtered link (#4999), so it
// stays pure: no React, no store, no `"use client"`. A server component cannot import the
// sessionStorage-persisted store module, and a client module imported there is a reference, not
// a callable function.

import { BUILT_IN_ROLE_LABELS, BUILT_IN_ROLE_NAMES } from "@/lib/authz/registry";
import {
	filterStateFromUrl,
	type ParamReader,
} from "@/lib/query/filter-url-codec";

/** The unified row the members table renders — a member or a pending invitation. */
export interface MemberRowView {
	/** Unique row id (= key) — satisfies DataTable's `{ id?: string }` constraint. */
	id: string;
	key: string;
	kind: "member" | "invite";
	refId: string;
	name: string;
	meta: string;
	avatar: string;
	role: string;
	teams: string[];
	status: "active" | "pending" | "suspended";
	activity: string;
	isYou: boolean;
	/**
	 * A pending invitation's link expiry, formatted against the page's `asOf` (#6827): "expires in
	 * 3 days" or, once past, "expired 2 days ago". Absent on member rows.
	 */
	expiry?: { label: string; expired: boolean };
	/**
	 * The groups whose role mapping sets this member's role (#8651 Q4): the role select is disabled
	 * with them named, because the server refuses a hand change. Absent when no mapping sets it.
	 */
	roleManagedBy?: readonly string[];
	/** The member's linked teams, by name, with the group each follows (#8651 Q3). */
	managedTeams?: ReadonlyMap<string, string | null>;
}

/** The members list's filter state (a type alias, for the store's `Record` constraint). */
export type MembersFilters = {
	search: string;
	/** `MemberRowView["status"]` values. */
	statuses: string[];
	/** Org role names. */
	roles: string[];
	/** Team names. */
	teams: string[];
};

/** Pristine filters — the store's defaults and the Reset target. */
export const DEFAULT_MEMBERS_FILTERS: MembersFilters = {
	search: "",
	statuses: [],
	roles: [],
	teams: [],
};

/** The status facet's options. Finite and known → a literal list, not free strings. */
export const MEMBER_STATUS_OPTIONS = [
	{ value: "active", label: "Active" },
	{ value: "pending", label: "Pending" },
	{ value: "suspended", label: "Suspended" },
] as const;

/**
 * The role facet's options.
 *
 * `owner` is present here but NOT in the row-level role picker: an owner's role cannot be
 * reassigned from this table, yet owners must still be findable. Keeping the two lists separate
 * is the point — conflating them is how "filter by owner" and "demote the owner" became the
 * same array.
 */
export const MEMBER_ROLE_FILTER_OPTIONS = BUILT_IN_ROLE_NAMES.map((value) => ({
	value,
	label: BUILT_IN_ROLE_LABELS[value],
}));

/** The roles a member's inline role picker may assign. Never includes `owner`. */
export const ASSIGNABLE_ROLE_OPTIONS = ["admin", "operator", "viewer"] as const;

/** The stable query object that IS the `members.page` read's input — and so its query key. */
export interface NormalizedMembersQuery {
	search?: string;
	statuses?: string[];
	roles?: string[];
	teams?: string[];
}

/** Sorted, deduped copy of a selection — or undefined when empty. */
function normalizeList(values: string[]): string[] | undefined {
	if (values.length === 0) return undefined;
	return [...new Set(values)].sort();
}

/** Normalize filter state into the stable query object (trim, sort, drop empties). */
export function normalizeMembersQuery(
	filters: MembersFilters,
	search: string,
): NormalizedMembersQuery {
	const query: NormalizedMembersQuery = {};
	const trimmed = search.trim();
	if (trimmed) query.search = trimmed;
	const statuses = normalizeList(filters.statuses);
	if (statuses) query.statuses = statuses;
	const roles = normalizeList(filters.roles);
	if (roles) query.roles = roles;
	const teams = normalizeList(filters.teams);
	if (teams) query.teams = teams;
	return query;
}

/**
 * The members list's query for a URL — the key the client settles on once `useFilterUrlSync` has
 * read the link (and the debounced search has landed with it), so it is the key the route must
 * prefetch for a pasted filtered link to render filtered rather than as the unfiltered
 * placeholder (#4999, the audit's F8 — the #4980 class on `~/runners`).
 */
export function membersQueryFromUrl(params: ParamReader): NormalizedMembersQuery {
	const filters = filterStateFromUrl(params, DEFAULT_MEMBERS_FILTERS);
	return normalizeMembersQuery(filters, filters.search);
}
