// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { cloudListLabel } from "@repo/cloud-catalog";
import { HydrationBoundary, type Query, dehydrate } from "@tanstack/react-query";
import { ConnectorsPage } from "@/components/connectors/connectors-page";
import { DEFAULT_CONNECTION_FILTERS, normalizeConnectionQuery } from "@/components/connectors/connections";
import { retiredParamsPatch } from "@/components/connectors/connectors-url";
import { getQueryClient } from "@/lib/query/client";
import { filterStateFromUrl, paramReader } from "@/lib/query/filter-url-codec";
import { serverOrpc } from "@/lib/rpc/server";
import { pageMetadata } from "@/lib/seo/page-metadata";
import { getTranslations } from "next-intl/server";

/** The tab title and description, in the interface language; the clouds named are the ones offered. */
export async function generateMetadata() {
	const t = await getTranslations("connectors.metadata");
	return pageMetadata({ title: t("title"), description: t("description", { clouds: cloudListLabel() }) });
}

/**
 * Whether a cached query is this page's own settled read. The server QueryClient is one per request
 * (`cache()`) and the `[org]` layout hands its shell reads to the client through its own boundary,
 * so dehydrating everything would serialize those into this page's HTML a second time.
 */
function isConnectorsRead(query: Pick<Query, "queryKey" | "state">): boolean {
	const [path] = query.queryKey;
	return query.state.status === "success" && Array.isArray(path) && path[0] === "connectors";
}

/**
 * Connectors route (#6124, ADR 0005; redesign 2026-12-26). Prefetches EXACTLY the keys the client asks
 * for on first paint, in-process through the read router, so the first paint is the table, not a
 * skeleton that then fetches:
 *
 * - `connectors.board` — the catalogue with this org's connections, the manage capability and what
 *   this deployment offers (no input);
 * - `connectors.connections` — the list's FIRST keyset page for the link's filters (an older link's
 *   `?type=cloud` / `?groups=` / `?health=` read as the page reads them), under exactly the infinite
 *   key `useKeysetList` asks for. The rest are read in the browser as the reader scrolls.
 *
 * The render creates no row: the pending identity a connect binds to is started when the person
 * presses Connect. `loading.tsx` covers the prefetch window.
 */
export default async function ConnectorsRoute({
	params,
	searchParams,
}: {
	params: Promise<{ org: string }>;
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
	const { org: orgSlug } = await params;
	const reader = paramReader(await searchParams);
	const filters = { ...filterStateFromUrl(reader, DEFAULT_CONNECTION_FILTERS), ...retiredParamsPatch(reader) };
	const input = normalizeConnectionQuery(filters);
	const queryClient = getQueryClient();
	const rpc = serverOrpc();
	// `retry: false`: a refusal or a transient failure must not hold the first byte; the browser
	// reads again under its own retry rule. Not part of the key.
	await Promise.all([
		queryClient.prefetchQuery(rpc.connectors.board.queryOptions({ input: {}, retry: false })),
		queryClient.prefetchInfiniteQuery(
			rpc.connectors.connections.infiniteOptions({
				input: (cursor: string | null) => (cursor === null ? input : { ...input, cursor }),
				initialPageParam: null,
				getNextPageParam: (last) => last.nextCursor,
				retry: false,
			}),
		),
	]);

	return (
		<HydrationBoundary state={dehydrate(queryClient, { shouldDehydrateQuery: isConnectorsRead })}>
			<ConnectorsPage orgSlug={orgSlug} />
		</HydrationBoundary>
	);
}
