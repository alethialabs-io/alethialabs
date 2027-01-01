// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { HydrationBoundary, dehydrate } from "@tanstack/react-query";
import {
	classificationQueryFromUrl,
	type NormalizedClassificationQuery,
} from "@/components/classification/classification-filters";
import { ClassificationManager } from "@/components/classification/classification-manager";
import { ClassificationNoAccess } from "@/components/classification/classification-no-access";
import { settledReadOf } from "@/components/settings/members/people-reads";
import { getQueryClient } from "@/lib/query/client";
import { paramReader } from "@/lib/query/filter-url-codec";
import { selectionFromUrl } from "@/lib/query/view-url-params";
import { readRefusalOf, retryUnlessRefused } from "@/lib/rpc/refusal";
import { serverOrpc } from "@/lib/rpc/server";
import { pageMetadata } from "@/lib/seo/page-metadata";
import { getTranslations } from "next-intl/server";

/** The tab title and description, in the interface language. */
export async function generateMetadata() {
	const t = await getTranslations("access.metadata");
	return pageMetadata({ title: t("classificationTitle"), description: t("classificationDescription") });
}

/**
 * `/{org}/~/settings/classification` — the org's classification taxonomy (#6129, the jobs slice's
 * shape). Prefetched in-process through the read router: the FIRST PAGE of the rail's walk —
 * unsearched, and for the link's `?search=` — under the infinite key `useKeysetList` builds, the
 * edit decision that decides which controls render, who holds `org:edit` when the viewer does not
 * (the read-only notice names them), and the "In use" line of the dimension the page opens on (the
 * link's `?selected=` when the page holds it, else the first) — so the first paint carries all of it,
 * the server's HTML and the hydrating browser draw the same page, and nothing is fetched on mount (B1). A viewer the taxonomy read
 * refuses (`org:view`) gets the no-access render as their own state, not the blank slate (B4).
 */
export default async function ClassificationSettingsPage({
	searchParams,
}: {
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
	const params = paramReader(await searchParams);
	const filtered = classificationQueryFromUrl(params);
	const queryClient = getQueryClient();
	const rpc = serverOrpc();
	/** The first page of one search's walk, under the infinite key `useKeysetList` reads. */
	const railOptions = (filter: NormalizedClassificationQuery) =>
		rpc.classification.dimensionsPage.infiniteOptions({
			input: (cursor: string | null) => (cursor === null ? filter : { ...filter, cursor }),
			initialPageParam: null,
			getNextPageParam: (last) => last.nextCursor,
			retry: retryUnlessRefused,
		});
	const linked = railOptions(filtered);
	await Promise.all([
		queryClient.prefetchInfiniteQuery(railOptions({})),
		filtered.search ? queryClient.prefetchInfiniteQuery(linked) : undefined,
		queryClient.prefetchQuery(rpc.classification.canEdit.queryOptions({ input: undefined, staleTime: 5 * 60_000 })),
		queryClient.prefetchQuery(
			rpc.classification.editors.queryOptions({ input: undefined, staleTime: 5 * 60_000, retry: retryUnlessRefused }),
		),
	]);
	if (readRefusalOf(queryClient.getQueryState(linked.queryKey)?.error) === "forbidden") {
		return <ClassificationNoAccess />;
	}
	const rows = queryClient.getQueryData(linked.queryKey)?.pages[0]?.rows ?? [];
	const selectedId = selectionFromUrl(params);
	const opensOn = rows.find((d) => d.id === selectedId) ?? rows[0];
	if (opensOn) {
		await queryClient.prefetchQuery(
			rpc.classification.dimensionBreakdown.queryOptions({
				input: { dimensionId: opensOn.id },
				retry: retryUnlessRefused,
			}),
		);
	}

	return (
		<HydrationBoundary state={dehydrate(queryClient, { shouldDehydrateQuery: settledReadOf("classification") })}>
			<ClassificationManager />
		</HydrationBoundary>
	);
}
