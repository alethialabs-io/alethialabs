// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { HydrationBoundary, dehydrate } from "@tanstack/react-query";
import { notFound } from "next/navigation";
import { z } from "zod";
import { prefetchJobPane, prefetchJobsList } from "@/components/jobs/jobs-prefetch";
import { getQueryClient } from "@/lib/query/client";
import { paramReader } from "@/lib/query/filter-url-codec";
import { JobsClient } from "../jobs-client";

/**
 * `/{org}/~/jobs/{id}` — one job as a page (Jobs final design §1, "Open as a page"): the jobs
 * workspace with its list collapsed to a rail. Prefetches EXACTLY what the client reads on first
 * paint — the job (`jobs.detail`), the head of its log (`jobs.logsHead`), its changes, the request's
 * review when it opens on the Approval tab (`prefetchJobPane`), and the rail's first page under the
 * filters the link carries — in-process through the read router, so the page paints
 * without a client fetch. An id that cannot be a job is a 404 here rather than a failed read.
 * `loading.tsx` covers the prefetch window.
 */
export default async function JobDetailRoute({
	params,
	searchParams,
}: {
	params: Promise<{ org: string; id: string }>;
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
	const { id } = await params;
	if (!z.uuid().safeParse(id).success) notFound();

	const queryClient = getQueryClient();
	const reader = paramReader(await searchParams);
	await Promise.all([prefetchJobPane(queryClient, id, reader.get("tab")), prefetchJobsList(queryClient, reader)]);

	return (
		<HydrationBoundary state={dehydrate(queryClient)}>
			<JobsClient focusJobId={id} />
		</HydrationBoundary>
	);
}
