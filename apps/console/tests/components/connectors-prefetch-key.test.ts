// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6124 (RUBRIC B1), carried into the 2026-12-26 redesign: the route prefetches EXACTLY the key the
// connections list asks for on first paint, so the first paint is a cache hit. The route builds its
// input from the URL (`filterStateFromUrl` + `retiredParamsPatch` → `normalizeConnectionQuery`); the
// page builds its input from the filter store once `useFilterUrlSync` has read the same URL into it
// and the legacy patch has been applied. Both must land on one infinite key — for a pristine link, a
// filtered one and an OLD link (`?type=cloud`, `?groups=`, `?health=`). The board is a second key
// that takes no input, so it cannot drift.

import { describe, expect, it } from "vitest";
import { DEFAULT_CONNECTION_FILTERS, normalizeConnectionQuery } from "@/components/connectors/connections";
import { retiredParamsPatch } from "@/components/connectors/connectors-url";
import { filterStateFromUrl, filtersFromUrl, paramReader } from "@/lib/query/filter-url-codec";
import { orpc } from "@/lib/rpc/client";

/** The input the ROUTE prefetches for a link's query string. */
function routeInput(qs: string) {
	const reader = paramReader(Object.fromEntries(new URLSearchParams(qs)));
	return normalizeConnectionQuery({ ...filterStateFromUrl(reader, DEFAULT_CONNECTION_FILTERS), ...retiredParamsPatch(reader) });
}

/** The input the PAGE asks with once the URL is read into its store and the legacy patch applied. */
function pageInput(qs: string) {
	const url = new URLSearchParams(qs);
	const fromUrl = filtersFromUrl(url, DEFAULT_CONNECTION_FILTERS);
	return normalizeConnectionQuery({ ...DEFAULT_CONNECTION_FILTERS, ...fromUrl, ...retiredParamsPatch(url) });
}

/** The infinite query key `useKeysetList` reads for a given filter (lib/query/use-keyset-list.ts). */
function keyOf(input: ReturnType<typeof routeInput>) {
	return orpc.connectors.connections.infiniteOptions({
		input: (cursor: string | null) => (cursor === null ? input : { ...input, cursor }),
		initialPageParam: null,
		getNextPageParam: (last) => last.nextCursor,
	}).queryKey;
}

describe("connections list — the prefetched key is the key the page reads", () => {
	it.each(["", "search=prod", "kind=clouds", "kind=clouds,source&state=attention", "type=cloud", "groups=chart_repos&health=connected"])(
		"link `?%s`",
		(qs) => {
			expect(keyOf(pageInput(qs))).toEqual(keyOf(routeInput(qs)));
		},
	);

	it("reads an old link as the new filter", () => {
		expect(routeInput("type=cloud")).toEqual({ kind: ["clouds"] });
		expect(routeInput("groups=chart_repos&health=connected")).toEqual({ kind: ["registries"], state: ["healthy"] });
	});
});
