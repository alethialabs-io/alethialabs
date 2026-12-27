// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use client";

// The Connectors page's two reads (#6124, ADR 0005 D1; redesign 2026-12-26):
//
//   · `connectors.board` — the catalogue with this organization's connections, what the viewer may do
//     and what this deployment offers. No input: the picker, the connect flows and the manage window
//     look a connector up here whatever the filter.
//   · `connectors.connections` — the list: one keyset page per normalized filter (the console filter
//     standard; the normalized query is the input, so the key), with the facets on the first page.
//
// Both are prefetched by the route and hydrated, so the first paint carries the table. Live through
// the `connectors` topic on the org's change stream (lib/query/topics.ts): both keys sit under
// `orpc.connectors.key()`, so one hint refreshes both. There is no poll.

import { useQuery } from "@tanstack/react-query";
import { retryUnlessRefused } from "@/components/connectors/connectors-board";
import type { ConnectionFacets, ConnectionRow, NormalizedConnectionQuery } from "@/components/connectors/connections";
import { type KeysetList, useKeysetList } from "@/lib/query/use-keyset-list";
import { orpc } from "@/lib/rpc/client";

/**
 * The board read. `staleTime` is minutes, not the console's 30 s default: a change the viewer did not
 * make arrives as a `connectors` hint, and the viewer's own writes invalidate it directly.
 */
export function useConnectorsBoard() {
	return useQuery(
		orpc.connectors.board.queryOptions({
			input: {},
			staleTime: 5 * 60_000,
			retry: retryUnlessRefused,
		}),
	);
}

/** The connections list for one normalized filter — its key — paged by keyset cursor. */
export function useConnectionsList(filter: NormalizedConnectionQuery): KeysetList<ConnectionRow, ConnectionFacets> {
	return useKeysetList(orpc.connectors.connections, filter);
}
