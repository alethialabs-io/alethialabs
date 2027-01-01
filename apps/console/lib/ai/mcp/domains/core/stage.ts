// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `wait_for_job`'s `stage` (A-22, GP-X-08): where a job or an approval stands, in a few words an agent
// can repeat to the person — never null, and never the same for more than a minute while it runs. The
// step comes from the record (the job's status and the runner's last phase marker; the approval's
// status); the minutes so far come from the clock, which is what makes a 20-minute `apply` read as
// progress rather than as a stall. The minutes are written by `@repo/format`'s `formatMinutes`, as
// every other duration the console shows.
//
// Pure: the reads are lib/ai/mcp/domains/core/facts.ts's.

import { formatMinutes } from "@repo/format";
import type { JobProgress } from "./facts";

/** The statuses after which a job changes no more, and the word `stage` says for each. */
const FINISHED: Readonly<Record<string, string>> = {
	SUCCESS: "succeeded",
	FAILED: "failed",
	CANCELLED: "cancelled",
};

/**
 * `label` and the WHOLE minutes since `from`, e.g. `apply 7 min`, and `apply <1 min` in the first one.
 * Whole minutes, not rounded ones, so the phrase changes exactly once a minute.
 */
function since(label: string, from: Date, now: number): string {
	const minutes = Math.floor((now - from.getTime()) / 60_000);
	return `${label} ${formatMinutes(minutes >= 1 ? minutes : 0.5)}`;
}

/** The stage of a job, at `now` (epoch ms). */
export function jobStage(progress: JobProgress, now: number): string {
	const finished = FINISHED[progress.status];
	if (finished !== undefined) return finished;
	if (progress.status === "QUEUED") return since("queued", progress.queuedAt, now);
	if (progress.phase !== null) return since(progress.phase.name, progress.phase.at, now);
	if (progress.startedAt !== null) return since("starting", progress.startedAt, now);
	return since("starting", progress.queuedAt, now);
}

/**
 * What an approval's `stage` reads: while pending, that it waits for a person and how long the
 * request has left before it expires (which also moves every minute); once decided, its status.
 */
export function approvalStage(approval: { status: string; expires_at: string }, now: number): string {
	if (approval.status !== "pending") return approval.status;
	const expires = new Date(approval.expires_at).getTime();
	if (Number.isNaN(expires)) return "waiting for a person";
	return `waiting for a person, ${formatMinutes((expires - now) / 60_000)} left`;
}
