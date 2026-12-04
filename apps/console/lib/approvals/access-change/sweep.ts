// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Finishing access change requests an interrupted apply left `approved` (EDN-P1b, #8743).
//
// Approving a request commits `pending` → `approved` first, then runs the setting's write as the
// approver, then records `applied` or `failed` (./decide.ts). A process that stops between those
// steps leaves the row `approved`, and nothing else would ever end it. This sweep does: a row that has
// been `approved` for longer than {@link ACCESS_CHANGE_INTERRUPTED_GRACE_MS} is recorded `failed`, with
// {@link ACCESS_CHANGE_INTERRUPTED_OUTCOME} as its outcome.
//
// IT NEVER RUNS THE WRITE. An approval is a one-time decision a person made with the facts in front of
// them at that moment; replaying it later, unattended, would act on facts nobody looked at. The
// approver can approve a new request instead. The requester (MCP) reads `failed` as `rejected` — not
// made (`mcpStatusOf`, ./store.ts) — and the approver's request sheet shows the badge `Failed` with
// this outcome as the reason.
//
// THE COMPARE-AND-SET. The update matches `status = 'approved'` in its own WHERE clause, so a row that
// reached `applied`, `failed`, `rejected` or `expired` is never touched, and an apply that records its
// outcome at the same instant wins or loses cleanly: whichever update commits first moves the row off
// `approved`, and the other matches nothing (applyAccessChange then throws "could not be recorded").
// The grace period is what keeps the sweep from racing a write still in flight: a family's write is a
// single console action that finishes in seconds, so five minutes is far past any live apply.
//
// It runs in-process like the console's other sweepers (registerLoop + superviseLoop, booted from
// instrumentation.ts), on the service role because it spans every org. Running it on several
// instances is safe: the compare-and-set lets one of them finish a row and the rest match nothing.

import { and, eq, lt, type SQL, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { accessChangeRequests } from "@/lib/db/schema";
import { registerLoop, superviseLoop } from "@/lib/observability/heartbeats";
import { log } from "@/lib/observability/log";
import type { Executor } from "../binding";

/** How long a row may stay `approved` before the sweep records it interrupted. */
export const ACCESS_CHANGE_INTERRUPTED_GRACE_MS = 5 * 60 * 1000;

/** How often the sweep runs. */
export const ACCESS_CHANGE_SWEEP_INTERVAL_MS = 60 * 1000;

/** Stable supervision id (lib/observability/heartbeats.ts). */
export const ACCESS_CHANGE_SWEEP_LOOP_ID = "access-change-sweep";

/**
 * The outcome an interrupted request is recorded with, as the approver reads it under "Why it was not
 * applied". It does not claim the setting is unchanged: the process may have stopped after the write
 * and before its outcome was recorded, so the approver is asked to look.
 */
export const ACCESS_CHANGE_INTERRUPTED_OUTCOME =
	"Interrupted: the console stopped before it recorded whether this change was made, and it is never retried on its own. Check the setting, and approve a new request if it still needs changing.";

/** The counts one tick reports to /health. */
export interface AccessChangeSweepResult {
	interrupted: number;
}

/** The instant before which an `approved` row counts as interrupted, at `now`. */
export function interruptedCutoff(now: Date): Date {
	return new Date(now.getTime() - ACCESS_CHANGE_INTERRUPTED_GRACE_MS);
}

/** The rows the sweep finishes: still `approved`, and decided before `cutoff`. */
export function interruptedWhere(cutoff: Date): SQL | undefined {
	return and(eq(accessChangeRequests.status, "approved"), lt(accessChangeRequests.decided_at, cutoff));
}

/**
 * Records every request in `db` left `approved` for longer than the grace period at `now` as `failed`,
 * with {@link ACCESS_CHANGE_INTERRUPTED_OUTCOME}. One compare-and-set update; never runs a write.
 */
export async function finishInterruptedAccessChanges(
	db: Executor,
	now: Date = new Date(),
): Promise<AccessChangeSweepResult> {
	const finished = await db
		.update(accessChangeRequests)
		.set({ status: "failed", outcome: ACCESS_CHANGE_INTERRUPTED_OUTCOME, updated_at: sql`now()` })
		.where(interruptedWhere(interruptedCutoff(now)))
		.returning({ id: accessChangeRequests.id, org_id: accessChangeRequests.org_id, feature: accessChangeRequests.feature });
	for (const row of finished) {
		log.warn("[access-change] an approved change was interrupted before its outcome was recorded", {
			request_id: row.id,
			org_id: row.org_id,
			feature: row.feature,
		});
	}
	return { interrupted: finished.length };
}

/** One sweep with the production wiring. */
export function runAccessChangeSweep(): Promise<AccessChangeSweepResult> {
	return finishInterruptedAccessChanges(getServiceDb());
}

declare global {
	var __alethiaAccessChangeSweep: ReturnType<typeof setInterval> | undefined;
}

/**
 * Starts the sweep in-process every {@link ACCESS_CHANGE_SWEEP_INTERVAL_MS} (idempotent across HMR).
 * Not started without a database.
 */
export function startAccessChangeSweeper(): void {
	if (globalThis.__alethiaAccessChangeSweep) return;
	if (!process.env.ALETHIA_DATABASE_URL) return;
	registerLoop(ACCESS_CHANGE_SWEEP_LOOP_ID, { intervalMs: ACCESS_CHANGE_SWEEP_INTERVAL_MS });
	globalThis.__alethiaAccessChangeSweep = setInterval(() => {
		void superviseLoop(ACCESS_CHANGE_SWEEP_LOOP_ID, runAccessChangeSweep);
	}, ACCESS_CHANGE_SWEEP_INTERVAL_MS);
}
