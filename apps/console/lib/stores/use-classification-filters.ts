// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings · Classification's filter store — the console filter standard: createFilterStore + URL
// sync (the manager wires useFilterUrlSync). Not persisted (#6814): the link is the only memory, so
// the route prefetches exactly the first page the first paint shows. Before this the manager kept
// its search in a `useState` mirror and wrote `?search=` by hand, which no guard could see.

import {
	type ClassificationFilters,
	DEFAULT_CLASSIFICATION_FILTERS,
} from "@/components/classification/classification-filters";
import { createFilterStore } from "@/lib/stores/create-filter-store";

/** Filter selections for `/{org}/~/settings/classification`: the taxonomy search. */
export const useClassificationFilters = createFilterStore<ClassificationFilters>({
	name: "settings-classification-filters",
	defaults: DEFAULT_CLASSIFICATION_FILTERS,
});
