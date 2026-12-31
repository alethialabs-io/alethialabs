// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { HydrationBoundary, dehydrate } from "@tanstack/react-query";
import { getTranslations } from "next-intl/server";
import { notFound } from "next/navigation";
import { z } from "zod";
import { ClusterRecord } from "@/components/clusters/cluster-record";
import { isClustersRead } from "@/components/clusters/clusters-reads";
import { getQueryClient } from "@/lib/query/client";
import { serverOrpc } from "@/lib/rpc/server";
import { pageMetadata } from "@/lib/seo/page-metadata";

/** The tab title and description, in the interface language. */
export async function generateMetadata() {
	const t = await getTranslations("environments.clusters.record");
	return pageMetadata({ title: t("metadataTitle"), description: t("metadataDescription") });
}

/**
 * `/{org}/~/clusters/{cluster}` — one cluster's record as its own page (clusters design 2026-12-29).
 * Prefetches EXACTLY the key the client reads — `clusters.detail` for this id, in-process through the
 * read router for the actor the address resolves — so the first paint is the record, and the header's
 * crumb names the cluster from the same cache entry. An id that cannot be a cluster is a 404 here,
 * before any read; one the viewer cannot see, or that is gone, reads null and the record 404s too, so
 * the two cannot be told apart. A failed prefetch is not dehydrated; the record then renders its own
 * refusal or error. `loading.tsx` covers the prefetch window.
 */
export default async function ClusterRoute({ params }: { params: Promise<{ org: string; cluster: string }> }) {
	const { org, cluster } = await params;
	if (!z.uuid().safeParse(cluster).success) notFound();

	const queryClient = getQueryClient();
	await queryClient.prefetchQuery(
		serverOrpc().clusters.detail.queryOptions({ input: { clusterId: cluster }, retry: false }),
	);

	return (
		<HydrationBoundary state={dehydrate(queryClient, { shouldDehydrateQuery: isClustersRead })}>
			<ClusterRecord clusterId={cluster} orgSlug={org} />
		</HydrationBoundary>
	);
}
