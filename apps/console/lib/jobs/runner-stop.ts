// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The jobs a runner must stop: what the heartbeat returns in `cancelled_job_ids` (#9468).
//
// A job the console ends while a runner still holds it is one of the job machine's
// RUNNER_STOP_EVENTS (lib/state-machines/job.ts): a person's cancel (CANCELLED), or recover_stale_jobs
// failing it at the attempts cap or once its apply started (FAILED, stamped `recovery_failed_at`). Both
// keep `runner_id`, and in both the runner may still be running it — the stalled-but-alive rule of
// recover_stale_jobs fires only for a runner that is heartbeating. Its status posts are answered
// `200 {applied:false}`, which does not stop it, so this list is how it learns: the runner calls
// cancelIfRunning on each id (apps/runner/internal/agent/runner.go applyHeartbeatCancels), which tears
// the job down exactly as a cancel does, and is a no-op for a job it is not running.
//
// The primary cancel path is a pushed wake-stream event; a recovery fail has none, so for it the
// heartbeat is the only path. The field keeps its old name so every runner already deployed acts on it.

import { sql } from "drizzle-orm";
import type { Db } from "@/lib/db";

/**
 * How long after the console ended a job it is still returned. The runner heartbeats every 30
 * seconds, so this is sixty ticks; it bounds the set, and a later late report refreshes `updated_at`.
 */
export const RUNNER_STOP_WINDOW_MINUTES = 30;

/**
 * The ids of the jobs `runnerId` holds that the console has ended under it — cancelled, or failed by
 * recovery — within the stop window. The runner stops each one it is still running.
 */
export async function jobsRunnerMustStop(db: Pick<Db, "execute">, runnerId: string): Promise<string[]> {
	const rows = await db.execute<{ id: string }>(
		sql`select id from public.jobs
		    where runner_id = ${runnerId}::uuid
		      and updated_at > now() - make_interval(mins => ${RUNNER_STOP_WINDOW_MINUTES})
		      and (status = 'CANCELLED'
		           or (status = 'FAILED' and execution_metadata->>'recovery_failed_at' is not null))`,
	);
	return rows.map((r) => r.id);
}
