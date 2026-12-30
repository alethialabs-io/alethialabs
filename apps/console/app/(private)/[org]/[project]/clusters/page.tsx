// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { HydrationBoundary, dehydrate } from "@tanstack/react-query";
import { notFound, redirect } from "next/navigation";
import { prefetchClustersList } from "@/components/clusters/clusters-prefetch";
import { legacySelectionHref } from "@/components/clusters/clusters-query";
import { isClustersRead } from "@/components/clusters/clusters-reads";
import { resolveProjectOr404 } from "@/lib/projects/resolve-project-or-404";
import { getQueryClient } from "@/lib/query/client";
import { paramReader } from "@/lib/query/filter-url-codec";
import { getTranslations } from "next-intl/server";
import { pageMetadata } from "@/lib/seo/page-metadata";
import { ClustersClient } from "../../~/clusters/clusters-client";

export async function generateMetadata() {
	const t = await getTranslations("projects.metadata");
	return pageMetadata({ title: t("clustersTitle"), description: t("clustersDescription") });
}

/**
 * `/{org}/{project}/clusters` — the project's clusters, one per environment that runs one. The org
 * clusters list, SCOPED to this project: the project id is part of the read's input, so the rows,
 * and the facet options are the project's own, and it is never a filter in the bar or the query
 * string. Prefetches the first keyset page of the pristine list and of the link's filters, as the
 * org route does. `loading.tsx` covers the prefetch window. A row opens the cluster's own page, the
 * one the org list opens; an old `?selected=<id>` link redirects there.
 */
export default async function ProjectClustersRoute({
	params,
	searchParams,
}: {
	params: Promise<{ org: string; project: string }>;
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
	const { org, project } = await params;
	const reader = paramReader(await searchParams);
	const legacy = legacySelectionHref(reader, org);
	if (legacy) redirect(legacy);
	// Null is the project 404; a lost session or a real failure never reaches this line.
	const projectId = (await resolveProjectOr404(project)) ?? notFound();

	const queryClient = getQueryClient();
	await prefetchClustersList(queryClient, reader, projectId);

	return (
		<HydrationBoundary state={dehydrate(queryClient, { shouldDehydrateQuery: isClustersRead })}>
			<ClustersClient projectId={projectId} />
		</HydrationBoundary>
	);
}
