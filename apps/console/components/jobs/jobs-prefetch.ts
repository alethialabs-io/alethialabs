// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import type { QueryClient } from "@tanstack/react-query";
import { DEFAULT_JOBS_FILTERS, normalizeJobsQuery } from "@/components/jobs/jobs-query";
import { currentTab, type PaneOpening, paneJobOf, paneOpeningOf, tabsFor } from "@/components/jobs/workspace/pane-model";
import type { WorkspaceTab } from "@/components/jobs/workspace/use-workspace-params";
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

/** The tab a link names (`?tab=`) when the job has it, else null — the pane's own rule (`currentTab`). */
function askedTab(tabs: readonly WorkspaceTab[], raw: string | null): WorkspaceTab | null {
	return tabs.find((tab) => tab === raw) ?? null;
}

/**
 * Prefetches what the job pane reads on first paint: the job, the head of its log and its changes —
 * and, when the pane opens on the Approval tab (a request that waits, or a link's `?tab=approval`),
 * the request's review the tab reads (`jobs.approvalReview`) and, on a plan whose request a deploy
 * used, that run's status. Without the review the server render of a waiting request was the tab's
 * skeleton until the client asked for it (RUBRIC B1). `tab` is the link's `?tab=`. A job the reader
 * cannot see settles as a refusal or `null` in the cache, which the pane renders.
 */
export async function prefetchJobPane(queryClient: QueryClient, jobId: string, tab: string | null = null) {
	const rpc = serverOrpc();
	await Promise.all([
		queryClient.prefetchQuery(rpc.jobs.detail.queryOptions({ input: { id: jobId } })),
		queryClient.prefetchQuery(rpc.jobs.logsHead.queryOptions({ input: { id: jobId } })),
		// The Changes tab is the default for a finished plan, deploy or drift check.
		queryClient.prefetchQuery(rpc.jobs.changes.queryOptions({ input: { id: jobId } })),
	]);
	const job = queryClient.getQueryData(rpc.jobs.detail.queryKey({ input: { id: jobId } }));
	if (!job?.approval) return;
	const pane = paneJobOf(job);
	if (currentTab(pane, askedTab(tabsFor(pane), tab), Date.now()) !== "approval") return;
	// The tab's run: the job itself on a deploy or destroy, else the run that used the plan's request.
	const consumed = job.job_type === "PLAN" ? job.approval.consumed_job_id : null;
	await Promise.all([
		queryClient.prefetchQuery(rpc.jobs.approvalReview.queryOptions({ input: { id: jobId } })),
		consumed ? queryClient.prefetchQuery(rpc.jobs.status.queryOptions({ input: { id: consumed } })) : null,
	]);
}

/**
 * How job `jobId` opens (its tabs, the tab it opens on now, and whether that is a request carrying
 * a note), for the job page's route skeleton; null for an id that cannot be a job, or a job that
 * could not be read — the skeleton then draws its generic body and the page answers for itself. It
 * reads `jobs.detail` — and, for an Approval opening, `jobs.approvalReview` — into `queryClient`, so
 * the page's own prefetch of the same keys in the same request is a cache hit, not a second read.
 */
export async function readPaneOpening(queryClient: QueryClient, jobId: string): Promise<PaneOpening | null> {
	if (!z.uuid().safeParse(jobId).success) return null;
	const rpc = serverOrpc();
	// A read that fails is null too: the skeleton is a guess either way; the page's own read reports it.
	const job = await queryClient.fetchQuery(rpc.jobs.detail.queryOptions({ input: { id: jobId } })).catch(() => null);
	if (!job) return null;
	const pane = paneJobOf(job);
	const now = Date.now();
	const opening = paneOpeningOf(pane, now);
	if (opening.tab !== "approval") return opening;
	// A review that cannot be read draws the tab without the note; the page's own read says why.
	const review = await queryClient.fetchQuery(rpc.jobs.approvalReview.queryOptions({ input: { id: jobId } })).catch(() => null);
	return paneOpeningOf(pane, now, Boolean(review?.sheet.approval.note));
}

/** The selected job of a list link (`?job=<uuid>`), or null — a malformed id prefetches nothing. */
export function selectedJobOf(params: ParamReader): string | null {
	const job = params.get("job");
	return job !== null && z.uuid().safeParse(job).success ? job : null;
}
