// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Deletes expired CLI idempotency keys (CLI-L11b, #6932). A key is held for a day
// (lib/cli/idempotency.ts); after that the claim path already treats its row as absent, so the sweep
// only keeps the table from growing. Deleting an expired row changes no answer.
//
// SAFE UNDER RACES AND REPEATS. The candidates are locked `FOR UPDATE SKIP LOCKED`, so two console
// instances ticking together split the work, and a row a claim is resetting at that moment is skipped
// rather than deleted under it. Running it twice deletes nothing the second time.
//
// It runs in-process like the console's other sweepers (registerLoop + superviseLoop, booted from
// instrumentation.ts), and reports counts only — never a key, a caller or an org.

import "server-only";
import { inArray, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { cliIdempotencyKeys } from "@/lib/db/schema";
import { registerLoop, superviseLoop } from "@/lib/observability/heartbeats";
import { log } from "@/lib/observability/log";

/** How often the sweep runs. Hourly: keys live a day, so nothing is gained by running more often. */
export const CLI_IDEMPOTENCY_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** At most this many rows are deleted per tick; a backlog drains over the following ticks. */
export const CLI_IDEMPOTENCY_SWEEP_BATCH = 1000;

/** Stable supervision id (lib/observability/heartbeats.ts). */
export const CLI_IDEMPOTENCY_SWEEP_LOOP_ID = "cli-idempotency-sweep";

/** What one tick reports to /health and the log. Counts only. */
export interface CliIdempotencySweepResult {
	deleted: number;
}

/** Deletes up to {@link CLI_IDEMPOTENCY_SWEEP_BATCH} expired keys; answers how many. */
export async function sweepExpiredCliIdempotencyKeys(): Promise<CliIdempotencySweepResult> {
	const db = getServiceDb();
	const t = cliIdempotencyKeys;
	const expired = db
		.select({ id: t.id })
		.from(t)
		.where(sql`${t.expires_at} <= now()`)
		.limit(CLI_IDEMPOTENCY_SWEEP_BATCH)
		.for("update", { skipLocked: true });
	const rows = await db.delete(t).where(inArray(t.id, expired)).returning({ id: t.id });
	const deleted = rows.length;
	if (deleted > 0) log.info("[cli] swept expired idempotency keys", { deleted });
	return { deleted };
}

declare global {
	var __alethiaCliIdempotencySweeper: ReturnType<typeof setInterval> | undefined;
}

/** Starts the hourly sweep (idempotent across HMR); heartbeat-supervised so /health sees it tick. */
export function startCliIdempotencySweeper(): void {
	if (globalThis.__alethiaCliIdempotencySweeper) return;
	if (!process.env.ALETHIA_DATABASE_URL) return; // no database configured yet
	registerLoop(CLI_IDEMPOTENCY_SWEEP_LOOP_ID, { intervalMs: CLI_IDEMPOTENCY_SWEEP_INTERVAL_MS });
	globalThis.__alethiaCliIdempotencySweeper = setInterval(() => {
		void superviseLoop(CLI_IDEMPOTENCY_SWEEP_LOOP_ID, () => sweepExpiredCliIdempotencyKeys());
	}, CLI_IDEMPOTENCY_SWEEP_INTERVAL_MS);
}
