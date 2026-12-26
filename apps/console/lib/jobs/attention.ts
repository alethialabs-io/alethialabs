// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE "NEEDS ATTENTION" RULE of the jobs list (Jobs final design, 2026-12-26, §0). Pure and
// client-safe: the server's pinned read (lib/queries/jobs.ts `queryJobsPinned`) narrows the scope
// to candidates in SQL and then asks THIS function which of them qualify and in what order, so the
// rule lives in one place and its unit test is the rule's specification.
//
// The rule is fixed on purpose — no dismiss button and nothing stored. A job leaves the group when
// the thing it waits on happens (the request is decided, the failure is re-planned, a runner takes
// the job, a later check or deploy answers the drift), never because somebody hid it.
//
// | Rank | Qualifies when | Line 2 says |
// |---|---|---|
// | 0 | an approval request on this plan is waiting and has not expired | Waiting for approval · 46 min left |
// | 1 | it failed in the last 24 h and nothing re-planned that environment since | Failed 41 min ago · not re-run yet |
// | 2 | it has been queued longer than {@link ATTENTION_QUEUED_MS} | Queued 6m 54s · no runner can take it |
// | 3 | a drift check in the last 24 h found drift and no later check or deploy answered it | 3 resources drifted from the last deploy |

import type { ExecutionMetadata } from "@/types/jsonb.types";

/**
 * How long a job may sit queued before it needs attention. The same threshold as the job page's
 * "no runner has taken it" notice (`RUNNER_WAIT_NOTICE_MS`), so the list and the pane agree on when
 * a wait stops being ordinary.
 */
export const ATTENTION_QUEUED_MS = 2 * 60_000;

/** How far back a failure or a drift finding still needs attention. */
export const ATTENTION_WINDOW_MS = 24 * 60 * 60_000;

/** How many attention rows the list shows before "N more need attention". */
export const ATTENTION_SHOWN = 4;

/** The most candidates the pinned read considers; the group never needs more than a screenful. */
export const ATTENTION_CANDIDATE_CAP = 50;

/** Why a job needs attention, in rank order. */
export type AttentionKind = "waiting" | "failed" | "queued" | "drift";

/** A job's place in the attention group. */
export interface Attention {
	kind: AttentionKind;
	/** 0 is the most urgent; the group sorts by rank, then oldest first. */
	rank: number;
}

/** The kinds in rank order: a kind's index is its rank. */
const RANKED: readonly AttentionKind[] = ["waiting", "failed", "queued", "drift"];

/** The newest approval request on a plan, as the list read joins it (S3): its id, status and expiry only. */
export interface LatestApproval {
	id: string;
	status: string;
	expires_at: string | Date;
}

/** What the rule reads of a job. Every field is on the list row. */
export interface AttentionSubject {
	status: string;
	job_type: string;
	created_at: string | Date;
	completed_at: string | Date | null;
	execution_metadata: ExecutionMetadata | null;
	/** The newest approval request on this plan (S3), or null when nobody asked. */
	latest_approval: LatestApproval | null;
	/**
	 * True when something later answered this job: for a failure, a later plan or deploy of the same
	 * environment (a re-plan); for a drift finding, a later drift check or deploy of it.
	 */
	followed_up: boolean;
}

/** The number of drifted resources a drift check recorded; 0 for any other job. */
export function driftedCount(metadata: ExecutionMetadata | null | undefined): number {
	const drifted = metadata?.drift_posture?.drifted;
	return typeof drifted === "number" && Number.isFinite(drifted) && drifted > 0 ? drifted : 0;
}

/** An instant as epoch milliseconds, or NaN when it cannot be read. */
function ms(at: string | Date | null | undefined): number {
	if (at === null || at === undefined) return Number.NaN;
	return (at instanceof Date ? at : new Date(at)).getTime();
}

/** True when an approval request is still waiting for a person at `now`. */
export function isWaitingApproval(approval: LatestApproval | null, now: number): boolean {
	return approval !== null && approval.status === "pending" && ms(approval.expires_at) > now;
}

/**
 * Whether a job needs attention at `now`, and why. Null when it does not. The ranks are checked in
 * order, so a job that would qualify twice is shown once, for its most urgent reason.
 */
export function attentionOf(job: AttentionSubject, now: number): Attention | null {
	const of = (kind: AttentionKind): Attention => ({ kind, rank: RANKED.indexOf(kind) });
	if (job.job_type === "PLAN" && isWaitingApproval(job.latest_approval, now)) return of("waiting");
	const finished = ms(job.completed_at ?? job.created_at);
	if (job.status === "FAILED" && !job.followed_up && now - finished < ATTENTION_WINDOW_MS) return of("failed");
	if (job.status === "QUEUED" && now - ms(job.created_at) > ATTENTION_QUEUED_MS) return of("queued");
	if (
		job.job_type === "DETECT_DRIFT" &&
		job.status === "SUCCESS" &&
		!job.followed_up &&
		driftedCount(job.execution_metadata) > 0 &&
		now - finished < ATTENTION_WINDOW_MS
	) {
		return of("drift");
	}
	return null;
}

/**
 * The attention group: every qualifying job with its reason, most urgent rank first and, within a
 * rank, the OLDEST first — the request closest to expiring, the failure waiting longest.
 */
export function attentionGroup<T extends AttentionSubject & { id: string }>(
	jobs: readonly T[],
	now: number,
): Array<{ job: T; attention: Attention }> {
	const seen = new Set<string>();
	const out: Array<{ job: T; attention: Attention }> = [];
	for (const job of jobs) {
		if (seen.has(job.id)) continue;
		const attention = attentionOf(job, now);
		if (attention === null) continue;
		seen.add(job.id);
		out.push({ job, attention });
	}
	return out.sort((a, b) => a.attention.rank - b.attention.rank || ms(a.job.created_at) - ms(b.job.created_at));
}
