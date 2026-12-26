// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Alerts page's filter store — the console filter standard's per-page state (see
// lib/query/README.md → "Server-side filters"). The page has one filtered list, Open now; its URL
// param map is `OPEN_URL_PARAMS` in components/alerts/alerts-query.ts, read by both the client's
// useFilterUrlSync and the route's server prefetch.

import {
	DEFAULT_OPEN_FILTERS,
	type OpenFilters,
} from "@/components/alerts/alerts-query";
import { createFilterStore } from "@/lib/stores/create-filter-store";

/** Session-persisted filter selections for the Alerts page's Open now list. */
export const useAlertOpenFilters = createFilterStore<OpenFilters>({
	name: "alert-open-filters",
	defaults: DEFAULT_OPEN_FILTERS,
	version: 1,
});
