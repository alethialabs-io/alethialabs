// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The approvals inbox's filter shape (approvals final design 2026-12-26 §7): which tab, the search and
// the three facets. Shared by the filter store, the route's server prefetch and the client, so the
// server and the browser build the SAME read key from the same link.
//
//   /{org}/~/approvals?view=others|decided&search=…&operation=…&through=…&environment=…
//                     &selected=<approval id> | &change=<access change id>
//
// `view` is omitted for Waiting on you; the credential facet is written `through` in the URL.

import { filterStateFromUrl, type ParamReader } from "@/lib/query/filter-url-codec";

/** The inbox's tabs, as the URL writes them. */
export const INBOX_TABS = ["mine", "others", "decided"] as const;

/** One inbox tab. */
export type InboxTab = (typeof INBOX_TABS)[number];

/** The URL param that names an open access change (a plan approval is `selected`). */
export const CHANGE_PARAM = "change";

/** The URL params the filters write under a name other than their own. */
export const APPROVALS_PARAM_NAMES = { credential: "through" } as const;

/** The store-held filter selections (a type alias — the factory's Record constraint). */
export type ApprovalsFilters = {
	/** The tab: `mine` (Waiting on you, the default), `others`, `decided`. */
	view: string;
	search: string;
	/** `deploy` / `destroy` / `release` / `delete_project` / `access`. */
	operation: string[];
	/** Requested through: credential kinds. */
	credential: string[];
	/** Environment ids. */
	environment: string[];
};

/** The view a bare link opens on: Waiting on you, nothing else selected. */
export const DEFAULT_APPROVALS_FILTERS: ApprovalsFilters = {
	view: "mine",
	search: "",
	operation: [],
	credential: [],
	environment: [],
};

/** The inbox's normalized read input: the whole of its key (the cursor is the page param, not here). */
export interface ApprovalsInboxQuery {
	view: InboxTab;
	search?: string;
	operation?: string[];
	credential?: string[];
	environment?: string[];
}

/** A sorted copy, or undefined for an empty selection, so equal selections build equal keys. */
function sorted(values: readonly string[]): string[] | undefined {
	return values.length ? [...values].sort() : undefined;
}

/** The tab a URL value names; an unknown value opens Waiting on you. */
export function inboxTabOf(value: string): InboxTab {
	return INBOX_TABS.find((tab) => tab === value) ?? "mine";
}

/**
 * Builds the stable read input from the selections: arrays sorted, empties dropped, the search
 * trimmed, the tab narrowed. The route's server component and the browser build the SAME object.
 */
export function normalizeApprovalsQuery(filters: ApprovalsFilters): ApprovalsInboxQuery {
	const query: ApprovalsInboxQuery = { view: inboxTabOf(filters.view) };
	const search = filters.search.trim();
	if (search) query.search = search;
	const operation = sorted(filters.operation);
	if (operation) query.operation = operation;
	const credential = sorted(filters.credential);
	if (credential) query.credential = credential;
	const environment = sorted(filters.environment);
	if (environment) query.environment = environment;
	return query;
}

/** The selections a link describes. */
export function approvalsFiltersFromUrl(params: ParamReader): ApprovalsFilters {
	return filterStateFromUrl(params, DEFAULT_APPROVALS_FILTERS, APPROVALS_PARAM_NAMES);
}

/** The normalized query a link describes — what the route prefetches and the client settles on. */
export function approvalsQueryFromUrl(params: ParamReader): ApprovalsInboxQuery {
	return normalizeApprovalsQuery(approvalsFiltersFromUrl(params));
}

/** How many of the facets and the search hold a value (the tab is not a filter). */
export function activeApprovalFilters(filters: ApprovalsFilters): number {
	return (
		(filters.search.trim() ? 1 : 0) +
		(filters.operation.length ? 1 : 0) +
		(filters.credential.length ? 1 : 0) +
		(filters.environment.length ? 1 : 0)
	);
}
