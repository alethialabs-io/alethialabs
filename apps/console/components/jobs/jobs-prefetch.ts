// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import type { QueryClient } from "@tanstack/react-query";
import { DEFAULT_JOBS_FILTERS, normalizeJobsQuery } from "@/components/jobs/jobs-query";
import { type PaneOpening, paneJobOf, paneOpeningOf } from "@/components/jobs/workspace/pane-model";
import { filterStateFromUrl, type ParamReader } from "@/lib/query/filter-url-codec";
import { retryUnlessRefused } from "@/lib/rpc/refusal";
import { serverOrpc } from "@/lib/rpc/server";
import { z } from "zod";

/**
 * Both jobs routes' prefetch, shared so the two cannot drift apart: the FIRST page of `jobs.page`
 * for the link's filters (and, on a project's route, the project as the scope), under EXACTLY the
 * infinite key `useKeysetList(orpc.jobs.page, normalizeJobsQuery(…))` asks for on first paint. oRPC
 * builds that key from `input(initialPageParam)`, and the initial page param is null on both sides,
 * so the key is the normalized query alone — the cursor is never in it (lib/query/README.md →
 * "Paging": a route that prefetches the first page uses `prefetchInfiniteQuery` with the same
 * `infiniteOptions`).
 */
export async function prefetchJobsList(queryClient: QueryClient, params: ParamReader, projectId?: string) {
	const query = normalizeJobsQuery(filterStateFromUrl(params, DEFAULT_JOBS_FILTERS), projectId);
	await queryClient.prefetchInfiniteQuery(
		serverOrpc().jobs.page.infiniteOptions({
			input: (cursor: string | null) => (cursor === null ? query : { ...query, cursor }),
			initialPageParam: null,
			getNextPageParam: (last) => last.nextCursor,
			retry: retryUnlessRefused,
		}),
	);
}

/**
 * Prefetches what the job pane reads on first paint: the job, the head of its log and its changes. A job the
 * reader cannot see settles as a refusal or `null` in the cache, which the pane renders.
 */
export async function prefetchJobPane(queryClient: QueryClient, jobId: string) {
	const rpc = serverOrpc();
	await Promise.all([
		queryClient.prefetchQuery(rpc.jobs.detail.queryOptions({ input: { id: jobId } })),
		queryClient.prefetchQuery(rpc.jobs.logsHead.queryOptions({ input: { id: jobId } })),
		// The Changes tab is the default for a finished plan, deploy or drift check.
		queryClient.prefetchQuery(rpc.jobs.changes.queryOptions({ input: { id: jobId } })),
	]);
}

/**
 * How job `jobId` opens (its tabs, and the tab it opens on now), for the job page's route skeleton;
 * null for an id that cannot be a job, or a job that could not be read — the skeleton then draws its
 * generic body and the page answers for itself. It reads `jobs.detail` into `queryClient`, so the
 * page's own prefetch of the same key in the same request is a cache hit, not a second read.
 */
export async function readPaneOpening(queryClient: QueryClient, jobId: string): Promise<PaneOpening | null> {
	if (!z.uuid().safeParse(jobId).success) return null;
	try {
		const job = await queryClient.fetchQuery(serverOrpc().jobs.detail.queryOptions({ input: { id: jobId } }));
		return job ? paneOpeningOf(paneJobOf(job), Date.now()) : null;
	} catch {
		// The skeleton is a guess either way; the page's own read reports what went wrong.
		return null;
	}
}

/** The selected job of a list link (`?job=<uuid>`), or null — a malformed id prefetches nothing. */
export function selectedJobOf(params: ParamReader): string | null {
	const job = params.get("job");
	return job !== null && z.uuid().safeParse(job).success ? job : null;
}
