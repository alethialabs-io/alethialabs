// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { HydrationBoundary, dehydrate } from "@tanstack/react-query";
import { notFound } from "next/navigation";
import { prefetchJobsRoute } from "@/components/jobs/jobs-prefetch";
import { resolveProjectOr404 } from "@/lib/projects/resolve-project-or-404";
import { getQueryClient } from "@/lib/query/client";
import { paramReader } from "@/lib/query/filter-url-codec";
import { getTranslations } from "next-intl/server";
import { pageMetadata } from "@/lib/seo/page-metadata";
import { JobsClient } from "../../~/jobs/jobs-client";

export async function generateMetadata() {
	const t = await getTranslations("projects.metadata");
	return pageMetadata({ title: t("jobsTitle"), description: t("jobsDescription") });
}

/**
 * `/{org}/{project}/jobs` — the project's jobs: the jobs table scoped to this project, so its
 * facet counts, its total and its first-run state are the project's own.
 *
 * Prefetches EXACTLY the key `JobsClient` reads on first paint — the first keyset page of `jobs.page`
 * for the URL's filters (the date range among them) and this project (#6121, #7483) — through the
 * same `prefetchJobsRoute` as `~/jobs/(list)/page.tsx`, the default view's pane included. It used
 * to prefetch the unfiltered `qk.jobs` list while the client read the page key, so the first paint
 * showed "No results." while a second request ran (F022). `loading.tsx` covers the prefetch window.
 */
export default async function ProjectJobsRoute({
	params,
	searchParams,
}: {
	params: Promise<{ org: string; project: string }>;
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
	const { project } = await params;
	// Null is the project 404; a lost session or a real failure never reaches this line.
	const projectId = (await resolveProjectOr404(project)) ?? notFound();

	const queryClient = getQueryClient();
	// The project is the list's scope: it reaches the read as its own field, never as a filter.
	const reader = paramReader(await searchParams);
	// The pane too: the link's job (`?job=`), so a shared link paints the job beside the list, or with
	// none the default view's job, the top of "Needs attention" (components/jobs/workspace/auto-open.ts).
	const defaultJobId = await prefetchJobsRoute(queryClient, reader, projectId);

	return (
		<HydrationBoundary state={dehydrate(queryClient)}>
			<JobsClient projectId={projectId} defaultJobId={defaultJobId} />
		</HydrationBoundary>
	);
}
