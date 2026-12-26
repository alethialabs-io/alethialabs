// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Copy + classification for the job lifecycle toast (hooks/use-job-toasts.ts). Pure, no
// React, so the driver stays thin and this stays unit-testable. Labels reuse the job-type
// catalog in ./format so the wording never drifts from the jobs table / overview card.

import type { ShellJob } from "@/lib/rpc/procedures/workspace";
import type { ProvisionJobStatus, ProvisionJobType } from "@/lib/db/schema";
import { JOB_TYPES } from "./format";

/**
 * Job types that deserve a live toast — user-initiated, foreground work. Internal/background
 * types (ANALYZE_REPO / DETECT_DRIFT run unattended) would only spam the user, so they're excluded.
 * (Connection verification is server-side now — instant, no job — so it never toasts.)
 */
export const NOTIFY_JOB_TYPES: ReadonlySet<ProvisionJobType> = new Set([
	"DEPLOY",
	"DESTROY",
	"PLAN",
	"DEPLOY_RUNNER",
	"UPDATE_RUNNER",
	"DESTROY_RUNNER",
]);

/** The visual phase a toast is in, collapsing the six job statuses to four outcomes. */
export type ToastPhase = "active" | "success" | "failed" | "cancelled";

/** Maps a job status to its toast phase (QUEUED/CLAIMED/PROCESSING all read as "active"). */
export function jobPhase(status: ProvisionJobStatus): ToastPhase {
	switch (status) {
		case "SUCCESS":
			return "success";
		case "FAILED":
			return "failed";
		case "CANCELLED":
			return "cancelled";
		default:
			return "active";
	}
}

/** The phases a job toast is shown for: never while the job runs (SPEC §2 rule 4: no spinner toast). */
export type FinishedPhase = Exclude<ToastPhase, "active">;

/**
 * The one sentence a finished job's toast says: what finished, and where ("Deploy failed — web ·
 * production."). The error itself is not repeated here; View job opens it, where it is shown whole.
 */
export function jobToastSentence(job: ShellJob, phase: FinishedPhase): string {
	const label = JOB_TYPES[job.job_type]?.label ?? job.job_type;
	// "project · environment" when both are joined; either alone is fine; nothing if neither.
	const scope = [job.project_name, job.environment_name].filter(Boolean).join(" · ");
	const what = phase === "success" ? `${label} complete` : phase === "failed" ? `${label} failed` : `${label} cancelled`;
	return scope ? `${what} — ${scope}.` : `${what}.`;
}
