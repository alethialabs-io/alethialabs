// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The connections list's filter store — the console filter standard's per-page state (see
// lib/query/README.md → "Server-side filters"). URL-synced by the page client through
// useFilterUrlSync (`?search=`, `?kind=`, `?state=`) and fed into `connectors.connections` through
// normalizeConnectionQuery.

import { type ConnectionFilters, DEFAULT_CONNECTION_FILTERS } from "@/components/connectors/connections";
import { createFilterStore } from "@/lib/stores/create-filter-store";

/**
 * The filter selections of /{org}/~/connectors, held in memory only: the URL is where they live, so
 * a refresh, Back and a pasted link reproduce them, and nothing is written to sessionStorage.
 */
export const useConnectorFilters = createFilterStore<ConnectionFilters>({
	name: "connector-filters",
	defaults: DEFAULT_CONNECTION_FILTERS,
	version: 2,
});
