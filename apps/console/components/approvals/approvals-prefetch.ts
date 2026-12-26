// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import type { QueryClient } from "@tanstack/react-query";
import {
	approvalsQueryFromUrl,
	CHANGE_PARAM,
	DEFAULT_APPROVALS_FILTERS,
	normalizeApprovalsQuery,
} from "@/components/approvals/approvals-query";
import type { ParamReader } from "@/lib/query/filter-url-codec";
import { selectionFromUrl } from "@/lib/query/view-url-params";
import { retryUnlessRefused } from "@/lib/rpc/refusal";
import { serverOrpc } from "@/lib/rpc/server";

/** A UUID: the only shape the reads by id accept. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The approvals route's prefetch: the FIRST keyset page of `approvals.inbox` under exactly the infinite
 * key `useKeysetList(orpc.approvals.inbox, …)` asks for (the cursor is the page param, never in the
 * key), for the pristine view the client renders before its store has read the link AND for the
 * link's filters it settles on — one key twice for a bare link, which TanStack dedupes. When the link
 * names a request (`?selected=<id>` or `?change=<id>`), its pane's read too, so an agent's link opens
 * straight onto the decision without paging the rail to find the row. A prefetch that fails is not
 * dehydrated; the client then renders its own refusal or error.
 */
export async function prefetchApprovalsRoute(queryClient: QueryClient, params: ParamReader): Promise<void> {
	const rpc = serverOrpc();
	const firstPage = (query: ReturnType<typeof normalizeApprovalsQuery>) =>
		queryClient.prefetchInfiniteQuery(
			rpc.approvals.inbox.infiniteOptions({
				input: (cursor: string | null) => (cursor === null ? query : { ...query, cursor }),
				initialPageParam: null,
				getNextPageParam: (last) => last.nextCursor,
				retry: retryUnlessRefused,
			}),
		);
	const selected = selectionFromUrl(params);
	const change = selectionFromUrl(params, CHANGE_PARAM);
	await Promise.all([
		firstPage(normalizeApprovalsQuery(DEFAULT_APPROVALS_FILTERS)),
		firstPage(approvalsQueryFromUrl(params)),
		selected && UUID.test(selected)
			? queryClient.prefetchQuery(rpc.approvals.get.queryOptions({ input: { id: selected }, retry: false }))
			: null,
		!selected && change && UUID.test(change)
			? queryClient.prefetchQuery(rpc.approvals.accessChanges.get.queryOptions({ input: { id: change }, retry: false }))
			: null,
	]);
}
