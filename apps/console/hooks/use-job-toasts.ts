"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useRef } from "react";
import { useParams, usePathname, useRouter } from "next/navigation";
import { notify } from "@repo/ui/notify";
import { useViewer } from "@/components/providers/viewer-provider";
import { useRecentJobsQuery } from "@/lib/query/use-jobs-query";
import type { ShellJob } from "@/lib/rpc/procedures/workspace";
import type { ProvisionJobStatus } from "@/lib/db/schema";
import { track } from "@/lib/analytics/track";
import { type FinishedPhase, NOTIFY_JOB_TYPES, jobPhase, jobToastSentence } from "@/lib/jobs/toast-copy";

/**
 * The single job-outcome toast driver (feedback system, #10094; SPEC §2 rows 10–12). Mount it
 * exactly once (via `<JobToaster />` in the app shell). It owns only the toast; the bell keeps the
 * durable record of every job.
 *
 * WHAT IT SAYS, AND WHEN:
 *   · nothing while a job runs — there is never a spinner toast (rule 4). The row, the job page and
 *     the button that started it show the progress;
 *   · nothing for a teammate's job (row 12: "it must be your job"). The feed's rows carry `user_id`;
 *     until the viewer is known, nothing is said;
 *   · nothing when the jobs pages are on screen (row 11): the job's status changes in place there;
 *   · otherwise, once it finishes: success as `notify.done`, failure as `notify.problem` (persistent),
 *     cancelled as `notify.done`, each with View job, one toast per job (`job-<id>`).
 *
 * Jobs already present in the first settled snapshot are treated as pre-existing and never toasted:
 * toasts are for work that started in THIS session.
 *
 * THE FEED IS THE ORG'S NEWEST JOBS, CAPPED (`SHELL_JOB_FEED_LIMIT`), so a job can leave it before it
 * finishes. Nothing is showing for it while it runs, so nothing has to be taken down; its outcome is
 * on the Jobs page and in the bell.
 */
export function useJobToasts(): void {
	const { data: jobs } = useRecentJobsQuery();
	const router = useRouter();
	const pathname = usePathname();
	const { org } = useParams<{ org: string }>();
	const { viewer } = useViewer();
	const viewerId = viewer?.id ?? null;

	// Ids present in the first settled snapshot — pre-existing work, never toasted.
	const knownRef = useRef<Set<string>>(new Set());
	// Last status seen per followed job — guards against re-emitting an unchanged status every time
	// the feed is read again (a `jobs` hint, a refocus).
	const statusRef = useRef<Map<string, ProvisionJobStatus>>(new Map());
	const seededRef = useRef(false);
	// The live org and path in refs: a "View job" closure made on one page must navigate correctly
	// after the person moves on, and the "is a jobs page showing" check must read the page NOW.
	const orgRef = useRef(org);
	const pathRef = useRef(pathname);
	useEffect(() => {
		orgRef.current = org;
		pathRef.current = pathname;
	}, [org, pathname]);

	useEffect(() => {
		// `undefined` = query not settled yet; wait for the first real fetch (including `[]`).
		if (jobs === undefined) return;

		// Seed the baseline from the first settled snapshot (even an empty one — so the
		// genuinely-first job of a session still toasts) and emit nothing.
		if (!seededRef.current) {
			for (const job of jobs) knownRef.current.add(job.id);
			seededRef.current = true;
			return;
		}

		for (const job of jobs) {
			if (knownRef.current.has(job.id)) continue;
			if (!NOTIFY_JOB_TYPES.has(job.job_type)) continue;
			if (statusRef.current.get(job.id) === job.status) continue;
			statusRef.current.set(job.id, job.status);
			const phase = jobPhase(job.status);
			if (phase === "active") continue;
			// Finished: it is remembered either way, so a later re-read never says it.
			knownRef.current.add(job.id);
			statusRef.current.delete(job.id);
			if (viewerId === null || job.user_id !== viewerId) continue;
			trackOutcome(job, phase);
			if (jobsPageShowing(pathRef.current)) continue;
			emit(job, phase);
		}

		// Forget the jobs that left the feed while running: nothing is showing for them.
		const inFeed = new Set(jobs.map((job) => job.id));
		for (const jobId of statusRef.current.keys()) {
			if (!inFeed.has(jobId)) statusRef.current.delete(jobId);
		}

		/** Says one finished job, with the way to it. */
		function emit(job: ShellJob, phase: FinishedPhase): void {
			const subject = `job-${job.id}`;
			const view = { onSelect: () => router.push(`/${orgRef.current}/~/jobs/${job.id}`) };
			const sentence = jobToastSentence(job, phase);
			if (phase === "failed") notify.problem(sentence, { subject, view });
			else notify.done(sentence, { subject, view });
		}
	}, [jobs, router, viewerId]);
}

/**
 * The value moment: the viewer's own project deploy actually finished (vs. `deploy_queued` = intent).
 * Counted whether or not a toast says it, and once per job, by the person who started it.
 */
function trackOutcome(job: ShellJob, phase: FinishedPhase): void {
	if (job.job_type !== "DEPLOY" || phase === "cancelled") return;
	track(phase === "success" ? "deploy_succeeded" : "deploy_failed", {
		jobId: job.id,
		provider: job.cloud_provider,
		stage: job.environment_stage,
	});
}

/** True on a page that already shows every job's status in place: the jobs list and a job's page. */
export function jobsPageShowing(pathname: string | null): boolean {
	if (pathname === null) return false;
	return /^\/[^/]+\/~\/jobs(?:\/|$)/.test(pathname);
}
