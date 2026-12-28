// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Runner offline" (alert catalogue #15, `system.runner.offline`). One alert per runner, and only for
// a SELF-HOSTED runner: the customer runs it, so the customer is the one who can restart it. A managed
// runner is Alethia's fleet, which Alethia watches; telling a customer one of ours went away would ask
// them to act on something they cannot touch.
//
// Raised when the offline sweep (sweep_offline_runners, programmables.sql) flips a runner that went
// silent; resolved once the runner is heard from again, by the pass below that runs on the same tick.

import { and, inArray, sql } from "drizzle-orm";
import type { getServiceDb } from "@/lib/db";
import { runners } from "@/lib/db/schema";
import { emitAlertEventSafe } from "./emit";
import { resolveAlertSafe } from "./lifecycle";

type ServiceDb = ReturnType<typeof getServiceDb>;

/** The signal's emit key. */
export const RUNNER_OFFLINE_KEY = "system.runner.offline";

/** The condition key of one runner. */
export function runnerSubject(runnerId: string): string {
	return `runner:${runnerId}`;
}

/**
 * A runner the offline sweep just flipped. A `type`, not an `interface`: `db.execute<T>` wants a row
 * type that is a `Record<string, unknown>`, which only a type alias satisfies implicitly.
 */
export type SweptRunner = {
	runner_id: string;
	org_id: string | null;
	runner_name: string;
};

/** Raises "Runner offline" for each self-hosted runner the sweep flipped. Returns how many it raised. */
export async function raiseRunnersOffline(db: ServiceDb, swept: readonly SweptRunner[]): Promise<number> {
	const candidates = swept.filter((r) => r.org_id !== null);
	if (candidates.length === 0) return 0;
	const selfHosted = await db
		.select({ id: runners.id })
		.from(runners)
		.where(
			and(
				inArray(
					runners.id,
					candidates.map((r) => r.runner_id),
				),
				sql`${runners.operator} = 'self'`,
			),
		);
	const ids = new Set(selfHosted.map((r) => r.id));
	let raised = 0;
	for (const r of candidates) {
		if (!r.org_id || !ids.has(r.runner_id)) continue;
		emitAlertEventSafe(r.org_id, RUNNER_OFFLINE_KEY, {
			title: `Runner offline: ${r.runner_name}`,
			summary: "The runner stopped answering. Jobs that need it wait until it is back or another runner can take them.",
			severity: "warning",
			resource_type: "runner",
			resource_id: r.runner_id,
			runner_id: r.runner_id,
			subject_key: runnerSubject(r.runner_id),
		});
		raised += 1;
	}
	return raised;
}

/**
 * Resolves "Runner offline" for every runner with an open alert that has been heard from again (no
 * longer OFFLINE, with a heartbeat inside the sweep's 45-second lease). Returns how many it resolved.
 */
export async function resolveRunnersBack(db: ServiceDb): Promise<number> {
	const back = await db.execute<{ org_id: string; subject_key: string }>(sql`
		SELECT a.org_id, a.subject_key
		  FROM public.alerts a
		  JOIN public.runners r ON a.subject_key = 'runner:' || r.id::text
		 WHERE a.signal = ${RUNNER_OFFLINE_KEY}
		   AND a.status <> 'resolved'
		   AND r.status <> 'OFFLINE'
		   AND r.last_heartbeat > now() - INTERVAL '45 seconds'
		 LIMIT 200
	`);
	const rows = [...back];
	for (const row of rows) resolveAlertSafe(row.org_id, RUNNER_OFFLINE_KEY, row.subject_key);
	return rows.length;
}
