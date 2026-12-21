// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { HydrationBoundary, dehydrate } from "@tanstack/react-query";
import { getTranslations } from "next-intl/server";
import { prefetchClustersList } from "@/components/clusters/clusters-prefetch";
import { isClustersRead } from "@/components/clusters/clusters-reads";
import { getQueryClient } from "@/lib/query/client";
import { paramReader } from "@/lib/query/filter-url-codec";
import { pageMetadata } from "@/lib/seo/page-metadata";
import { ClustersClient } from "./clusters-client";

/** The tab title and description, in the interface language. */
export async function generateMetadata() {
	const t = await getTranslations("environments.clusters.metadata");
	return pageMetadata({ title: t("title"), description: t("description") });
}

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * Clusters route (#6122, ADR 0005 D1). Prefetches EXACTLY the keys the list reads — the first keyset
 * page of `clusters.page` (LST-3 #7485), in-process through the read router, for the actor the
 * request's address resolves — and hydrates them, so the first paint is the list, not a skeleton
 * and a second request:
 *
 * - the pristine page (`{}`), which the client renders before its filter store has read the link;
 * - the page for the link's filters, the key it settles on once it has — the same key twice for a
 *   pristine link, which TanStack dedupes.
 *
 * The boundary carries only the clusters reads: the per-request QueryClient is shared with the
 * `[org]` layout, which hands its own shell reads down itself. A prefetch that fails is not
 * dehydrated; the list then renders its own refusal or error. `loading.tsx` covers the prefetch
 * window.
 */
export default async function ClustersRoute({ searchParams }: { searchParams: SearchParams }) {
	const queryClient = getQueryClient();
	await prefetchClustersList(queryClient, paramReader(await searchParams));

	return (
		<HydrationBoundary state={dehydrate(queryClient, { shouldDehydrateQuery: isClustersRead })}>
			<ClustersClient />
		</HydrationBoundary>
	);
}
