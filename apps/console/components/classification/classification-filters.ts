// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Pure filter plumbing for Settings · Classification — the console filter standard's "normalize"
// step (lib/query/README.md → "Server-side filters"). `classification.dimensionsPage`
// (`queryClassificationDimensionsPage`) filters AND pages the taxonomy server-side; the rail's one
// filter is the free-text search over dimensions and their values. The selected dimension is view
// state (`?selected=`, lib/query/view-url-params.ts), not a filter, so it is not here.

import { filterStateFromUrl, type ParamReader } from "@/lib/query/filter-url-codec";

/** The taxonomy rail's filter state (a type alias, for the store's `Record` constraint). */
export type ClassificationFilters = {
	search: string;
};

/** Pristine filters — the store's defaults and the Reset target. */
export const DEFAULT_CLASSIFICATION_FILTERS: ClassificationFilters = {
	search: "",
};

/** The rail's normalized filter state — the `classification.dimensionsPage` input, and so its key. */
export interface NormalizedClassificationQuery {
	search?: string;
}

/**
 * Normalize the (debounced) search into the stable query object (trim, drop empties). The search is
 * the rail's only filter, so it is the whole of the input.
 */
export function normalizeClassificationQuery(search: string): NormalizedClassificationQuery {
	const trimmed = search.trim();
	return trimmed ? { search: trimmed } : {};
}

/**
 * The rail's query for a link — the `classification.dimensionsPage` input the manager settles on
 * once `useFilterUrlSync` has read the link, so the route can prefetch exactly that first page.
 */
export function classificationQueryFromUrl(params: ParamReader): NormalizedClassificationQuery {
	const filters = filterStateFromUrl(params, DEFAULT_CLASSIFICATION_FILTERS);
	return normalizeClassificationQuery(filters.search);
}
