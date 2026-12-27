// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Pure, client-safe filter/query plumbing for the Alerts page's one filtered list, Open now — the
// console filter standard's "normalize" step (lib/query/README.md → "Server-side filters"). No React
// and no DB imports: types only, so this file is unit-testable on its own.
//
// The normalized object below is the `alerts.open` procedure's input — which is also its query
// key — and the procedure resolves it in SQL, with the facet counts coming from the builder's own
// UNFILTERED pass. The routing map and the dialogs read the PRISTINE rule and destination lists
// (`{}`), which take no filters, so nothing else on the page has a normalize step.

import type { AlertSeverity } from "@/lib/db/schema/enums";
import {
	filterStateFromUrl,
	type ParamReader,
} from "@/lib/query/filter-url-codec";

/** How long (ms) a typed Open now search waits before it becomes the list's query. */
export const SEARCH_DEBOUNCE = 300;

/** Sorted, deduped copy of a selection — or undefined when empty. */
function normalizeList(values: string[]): string[] | undefined {
	if (values.length === 0) return undefined;
	return [...new Set(values)].sort();
}

// ── Open now (the alerts list) ─────────────────────────────────────────────────

/** The Open now list's filter state. Search and facets apply to the resolved disclosure too. */
export type OpenFilters = {
	search: string;
	severity: string[];
	project: string[];
	signal: string[];
};

/** Pristine Open now filters — the store's defaults and the Reset target. */
export const DEFAULT_OPEN_FILTERS: OpenFilters = { search: "", severity: [], project: [], signal: [] };

/** The stable query for one view of the alerts list. */
export interface NormalizedOpenQuery {
	view: "open" | "resolved";
	search?: string;
	severity?: AlertSeverity[];
	project?: string[];
	signal?: string[];
}

/** Whether `v` is a severity (a URL can carry anything). */
function isSeverity(v: string): v is AlertSeverity {
	return v === "critical" || v === "warning" || v === "info";
}

/** Normalize Open now filter state into the stable query for `view`. */
export function normalizeOpenQuery(filters: OpenFilters, view: NormalizedOpenQuery["view"]): NormalizedOpenQuery {
	const query: NormalizedOpenQuery = { view };
	const search = filters.search.trim();
	if (search) query.search = search;
	const severity = normalizeList(filters.severity)?.filter(isSeverity);
	if (severity?.length) query.severity = severity;
	const project = normalizeList(filters.project);
	if (project) query.project = project;
	const signal = normalizeList(filters.signal);
	if (signal) query.signal = signal;
	return query;
}

// ── The URL ────────────────────────────────────────────────────────────────────

// The map is read by BOTH halves of the round trip: open-now.tsx hands it to `useFilterUrlSync`,
// and the alerts ROUTE decodes a pasted link through it to prefetch the filtered list (#4980). One
// copy, or the server prefetches a key the client never asks for.

/**
 * URL param per Open now filter. Unprefixed (alerts final design §4): the alerts list is the page's
 * first thing, and its keys are the ones a person shares.
 */
export const OPEN_URL_PARAMS = {
	search: "search",
	severity: "severity",
	project: "project",
	signal: "signal",
} satisfies Record<keyof OpenFilters, string>;

/** The list queries a URL names — the keys the client settles on once it has read the link. */
export interface AlertsUrlQueries {
	open: NormalizedOpenQuery;
}

/**
 * Decode an alerts URL into the normalized Open now query, exactly as the client's store holds it
 * once `useFilterUrlSync` has run and the debounce has caught up. The alerts route prefetches it so
 * a pasted filtered link renders its filtered list instead of the unfiltered rows as
 * `keepPreviousData` placeholders (#4980).
 */
export function alertsQueriesFromUrl(params: ParamReader): AlertsUrlQueries {
	return {
		open: normalizeOpenQuery(filterStateFromUrl(params, DEFAULT_OPEN_FILTERS, OPEN_URL_PARAMS), "open"),
	};
}
