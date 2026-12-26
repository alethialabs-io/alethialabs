// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// In-app alert-delivery retry sweep — the same self-hostable pattern as the stale-job
// recovery loop (lib/jobs/recovery.ts), NOT an external cron / EventBridge. Each app
// instance runs the interval; deliverOne claims rows atomically so concurrent instances
// never double-send. Inline dispatch (emit.ts) handles first-attempt latency; this just
// retries the ones that failed or were left pending. See dataroom/spec/mvp/25-alerting-notifications.md.

import { sweepExpiredApprovals } from "@/lib/alerts/approval-expiry";
import { sweepDueDeliveries } from "@/lib/alerts/dispatch";
import { sweepAlertRetention } from "@/lib/alerts/lifecycle";
import { sweepReminders, sweepSnoozeWakeups } from "@/lib/alerts/reminders";
import { sweepRetiredChannels } from "@/lib/alerts/retirement";
import { log } from "@/lib/observability/log";
import {
	registerLoop,
	superviseLoop,
} from "@/lib/observability/heartbeats";

const SWEEP_INTERVAL_MS = 60_000;

/** Stable supervision id for this loop (lib/observability/heartbeats.ts). */
export const ALERT_SCHEDULER_LOOP_ID = "alert-scheduler";

declare global {
	var __alethiaAlertSweep: ReturnType<typeof setInterval> | undefined;
}

/** Starts the periodic delivery sweep (idempotent across HMR/instances). Heartbeat-supervised
 *  (lib/observability/heartbeats.ts) so /health can see it ticking. */
export function startAlertScheduler(): void {
	if (globalThis.__alethiaAlertSweep) return;
	if (!process.env.ALETHIA_DATABASE_URL) return; // no DB configured yet

	registerLoop(ALERT_SCHEDULER_LOOP_ID, { intervalMs: SWEEP_INTERVAL_MS });
	globalThis.__alethiaAlertSweep = setInterval(() => {
		void superviseLoop(ALERT_SCHEDULER_LOOP_ID, async () => {
			// Retired destinations are switched off and their owners told once (lib/alerts/retirement.ts);
			// it never throws, so it cannot fail the delivery sweep it rides on.
			await sweepRetiredChannels();
			// Resolved alerts older than the retention window go, a bounded batch per tick. A failure is
			// logged and never fails the delivery sweep.
			await sweepAlertRetention().catch((err: unknown) =>
				log.warn("[alerts] retention sweep failed", { err }),
			);
			// A snooze whose time is up wakes and is told again; a rule that repeats reminds.
			await sweepSnoozeWakeups().catch((err: unknown) => log.warn("[alerts] snooze wake-up sweep failed", { err }));
			await sweepReminders().catch((err: unknown) => log.warn("[alerts] reminder sweep failed", { err }));
			// "Expires unanswered": a lapsed approval resolves its "Waiting on a person" alert.
			await sweepExpiredApprovals().catch((err: unknown) =>
				log.warn("[alerts] approval expiry sweep failed", { err }),
			);
			return sweepDueDeliveries();
		});
	}, SWEEP_INTERVAL_MS);
}
