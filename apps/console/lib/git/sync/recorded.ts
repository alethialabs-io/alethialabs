// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHAT THE LAST SYNC SAID, KEPT (GIT-G7b, #6937; founder ruling 2026-12-04).
//
// The "Alethia sync" check on a merge commit (report.ts) is written to GitHub and nowhere else, so the
// board could say only "the sync failed" — not why, not where the check is, not when the board last
// synced. Each time the sync reports, the same allow-listed input the check is rendered from is also
// recorded on the sync's newest DESIGN_FILE job (`execution_metadata.sync_report`), with the check
// run's id. That job is the merge's own record (one per attempt, retry.ts), so:
//
//   - the failure reason is the `failed` report's closed `reason` (worded by `FAILURE_TEXT`);
//   - "View check" is the recorded check run;
//   - "Synced <when>" is the moment a `synced` / `no_change` / `switched` report was recorded;
//   - each environment's route after the merge is the latest `synced` report (refresh.ts re-reports it
//     as plans, approvals and deploys move).
//
// A report the sync makes before it queued any job (no actor, the file removed) has no job to land on
// and is not recorded: the board then says the sync failed, in general words.
//
// Writing the record is the jobs row, so the change stream's `jobs` topic carries it to the board.

import "server-only";

import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { getServiceDb } from "@/lib/db";
import { jobs } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";
import { latestMergedPullRequest } from "./last-merge";
import { anySyncAttempt } from "./store";
import { syncCheckInput, type SyncCheckInput } from "./summary";

/** The `execution_metadata` key the record lives under. */
export const SYNC_REPORT_KEY = "sync_report";

/** One recorded report: what the check was asked to say, its run, and when. */
const recordedReport = z.object({
	input: syncCheckInput,
	check_run_id: z.string().nullable(),
	reported_at: z.string(),
});

/** A recorded report, parsed. */
export type RecordedSyncReport = z.infer<typeof recordedReport>;

/** The outcomes after which the board shows the file it synced. */
const SYNCED_OUTCOMES: ReadonlySet<SyncCheckInput["outcome"]> = new Set(["synced", "no_change", "switched"]);

/** What a merge's sync report is recorded against: the merge and its project. */
export interface ReportTarget {
	pullRequestId: string;
	mergeSha: string;
	projectId: string;
}

/** The newest sync DESIGN_FILE job of `target`'s merge, with its record; null when none was queued. */
async function newestAttempt(target: ReportTarget): Promise<{ id: string; metadata: unknown } | null> {
	const [row] = await getServiceDb()
		.select({ id: jobs.id, metadata: jobs.execution_metadata })
		.from(jobs)
		.where(
			and(
				eq(jobs.project_id, target.projectId),
				eq(jobs.job_type, "DESIGN_FILE"),
				anySyncAttempt(target.pullRequestId, target.mergeSha),
			),
		)
		.orderBy(desc(jobs.created_at))
		.limit(1);
	return row ?? null;
}

/** The record in `metadata`, or null when there is none or it does not parse. */
export function readRecordedReport(metadata: unknown): RecordedSyncReport | null {
	if (typeof metadata !== "object" || metadata === null || !(SYNC_REPORT_KEY in metadata)) return null;
	const parsed = recordedReport.safeParse(metadata[SYNC_REPORT_KEY]);
	return parsed.success ? parsed.data : null;
}

/**
 * Records `input` (and check run `checkRunId`, when the check was written) on the newest sync job of
 * `target`'s merge. A synced report keeps the moment the merge FIRST synced: a refresh moving an
 * environment's deploy forward does not make the board newer. Never throws: the record is for the
 * board, and a failure to keep it must not fail the sync.
 */
export async function recordSyncReport(
	target: ReportTarget,
	input: SyncCheckInput,
	checkRunId: string | null,
	now: Date = new Date(),
): Promise<void> {
	try {
		const attempt = await newestAttempt(target);
		if (!attempt) return;
		const prior = readRecordedReport(attempt.metadata);
		const keepTime = prior !== null && SYNCED_OUTCOMES.has(prior.input.outcome) && SYNCED_OUTCOMES.has(input.outcome);
		const record: RecordedSyncReport = {
			input: syncCheckInput.parse(input),
			check_run_id: checkRunId ?? prior?.check_run_id ?? null,
			reported_at: keepTime && prior ? prior.reported_at : now.toISOString(),
		};
		await getServiceDb()
			.update(jobs)
			.set({
				execution_metadata: sql`coalesce(${jobs.execution_metadata}, '{}'::jsonb) || jsonb_build_object(${SYNC_REPORT_KEY}::text, ${JSON.stringify(record)}::jsonb)`,
			})
			.where(eq(jobs.id, attempt.id));
	} catch (err) {
		log.warn("[git-sync] recording the sync report failed", { err, pullRequestId: target.pullRequestId });
	}
}

/** The last merge of a design target, and what its sync last reported. */
export interface LastMergeReport {
	pullRequestNumber: number;
	mergeSha: string;
	/** The newest sync attempt's record; null before the sync reported on a job. */
	report: RecordedSyncReport | null;
}

/**
 * The newest merge into `branch` of repository row `repoRowId` and its project `projectId`'s sync
 * record. Service role: the caller authorized `view` on the project and passes its own design target.
 */
export async function readLastMergeReport(projectId: string, repoRowId: string, branch: string): Promise<LastMergeReport | null> {
	const merge = await latestMergedPullRequest(repoRowId, branch);
	if (!merge || merge.mergeSha === null) return null;
	const attempt = await newestAttempt({ pullRequestId: merge.id, mergeSha: merge.mergeSha, projectId });
	return {
		pullRequestNumber: merge.number,
		mergeSha: merge.mergeSha,
		report: attempt ? readRecordedReport(attempt.metadata) : null,
	};
}
