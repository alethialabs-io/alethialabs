// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A LOST Activity write is counted and alerts (#10688, GP-X-11). An event that could not be written is a
// hole in the team record, and nothing reading the log can see a row that is not there, so the writer
// that lost it says so in three places at once:
//
//   · the OTel counter `alethia.activity.write_lost{path}` (lib/observability/metrics.ts), which is what
//     a dashboard or a rate alert reads;
//   · `system.platform.activity_write_lost` on the operator org (`ALETHIA_PLATFORM_ALERT_ORG_ID`), through
//     the existing platform paging pipeline (lib/alerts/catalog.ts, the same route `loop_degraded` takes),
//     latched per process so a database outage pages once per window, not once per request;
//   · an error log line, every time, latched or not: during an outage the alert's own delivery can fail.
//
// What this never does is fail the person's action. The operation the event records has already
// committed (the job is queued, the approval is decided); refusing the response would not undo it and
// would tell the person something false. And it never swallows the failure silently either.
//
// What it CANNOT see is a process that dies between a commit and its after-commit write: nothing runs
// to count it. Those rows are rebuilt from the approvals table by the read-side backfill
// (lib/approvals/events.ts `missingApprovalActivity`) for approval decisions; for the rest the gap is
// stated in #10688's PR.

import "server-only";
import { emitAlertEvent } from "@/lib/alerts/emit";
import { ACTIVITY_WRITE_LOST_EVENT } from "@/lib/alerts/catalog";
import { log } from "@/lib/observability/log";
import { type ActivityWritePath, recordActivityWriteLost } from "@/lib/observability/metrics";

/** How long the operator alert stays latched after it emitted, per process and path. */
export const ACTIVITY_LOST_ALERT_LATCH_MS = 15 * 60_000;

/** When each path last emitted the operator alert, in epoch ms. */
const latchedAt = new Map<ActivityWritePath, number>();

/** Forgets every latch. Tests only: a fresh process has none. */
export function resetActivityLostLatches(): void {
	latchedAt.clear();
}

/** What is known about a lost write: never the row's details, which may name things. */
export interface LostActivityWrite {
	path: ActivityWritePath;
	/** The catalogued event that was lost (a bounded, catalogued name). */
	event: string;
	orgId: string;
}

/**
 * Counts, logs and (unless latched) alerts one lost Activity write. Never throws and never awaits the
 * alert's delivery: it runs on a request's hot path, after the operation committed.
 */
export function reportLostActivityWrite(lost: LostActivityWrite, err: unknown, now: number = Date.now()): void {
	recordActivityWriteLost(lost.path);
	log.error("[activity] an Activity-log write was lost", {
		path: lost.path,
		event: lost.event,
		org_id: lost.orgId,
		err,
	});
	const last = latchedAt.get(lost.path);
	if (last !== undefined && now - last < ACTIVITY_LOST_ALERT_LATCH_MS) return;
	const operatorOrg = process.env.ALETHIA_PLATFORM_ALERT_ORG_ID;
	if (!operatorOrg) return;
	latchedAt.set(lost.path, now);
	void emitAlertEvent(operatorOrg, ACTIVITY_WRITE_LOST_EVENT, {
		title: "Activity log write lost",
		summary: `An Activity-log event (${lost.event}) could not be written on the ${lost.path} path. The team record is missing it.`,
		severity: "critical",
		resource_type: "activity_log",
		resource_id: lost.path,
	}).catch((alertErr: unknown) => {
		log.error(`[alerts] emit failed (${ACTIVITY_WRITE_LOST_EVENT})`, { event_key: ACTIVITY_WRITE_LOST_EVENT, err: alertErr });
	});
}

/**
 * Runs one Activity write AFTER the operation it records has committed, and answers whether it landed.
 * A failure is reported ({@link reportLostActivityWrite}) and answered `false`, never thrown: the
 * operation stands either way.
 *
 * `write` is the caller's own call of the one writer with a literal `event`, so the event name stays a
 * literal at the site where the census (scripts/beta-checks/event-catalogue.mjs) reads it; `lost` names
 * the same event for the count.
 */
export async function recordAfterCommit(write: () => Promise<void>, lost: LostActivityWrite): Promise<boolean> {
	try {
		await write();
		return true;
	} catch (err) {
		reportLostActivityWrite(lost, err);
		return false;
	}
}
