// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The supervised reconcile loop — one interval host for the B2c "keep proving it + self-heal + don't
// leak" reconcilers, a sibling to the stale-job recovery / fleet / alert / connection loops in
// instrumentation.ts. It ticks every 60s and, per reconciler, runs it only when its own effective
// interval has elapsed (convergence + reaper hot; drift schedule + GC cold), each wrapped in a
// heartbeat (lib/reconcile/heartbeat.ts) so a later /health endpoint + ops dashboard can see the
// layer is alive and whether each reconciler's last pass succeeded.
//
// Every reconciler is idempotent + reconvergent (safe under concurrent app instances) and isolated:
// `runTask` catches a throw per task, so one failing reconciler never aborts its siblings in the tick.

import { paddleTransactionBackfillEnabled, runPaddleTransactionBackfill } from "@/lib/billing/events/backfill";
// Registers the hosted фактура implementation of the invoice document port on Alethia's hosted
// instance (lib/billing/factura/register.ts says why each caller imports it).
import "@/lib/billing/factura/register";
import { getInvoiceDocuments } from "@/lib/billing/invoice-documents";
import { paddleOverageSweepEnabled, runPaddleOverageSweep } from "@/lib/billing/paddle/overage-sweeper";
import { stripeSecretKey } from "@/lib/billing/stripe-key";
import { runTrialNoticeSweep } from "@/lib/billing/trial/notices";
import { runCreditNoticeSend } from "@/lib/gifts/notice-sender";
import { runCreditNoticeSweep } from "@/lib/gifts/notices";
import { getServiceDb } from "@/lib/db";
import { sweepDriftSchedule } from "@/lib/drift/dispatch";
import { runEnterpriseSweep } from "@/lib/enterprise-plan/sweep";
import { sweepElenchDrafts } from "@/lib/elench/drafts-sweep";
import { sweepExpiredKubeconfigMints } from "@/lib/kubeconfig-mint/sweep";
import { sweepSilentRefreshers } from "@/lib/alerts/gitops-credential-alerts";
import { checkNoisyRules } from "@/lib/alerts/rule-stats";
import { sweepCloudReverify } from "@/lib/cloud-providers/reverify-sweep";
import { sweepExpiredPairings } from "@/lib/connectors/pairing-sweep";
import { DESCRIBED_PROPOSAL_SWEEP_MINUTES, sweepUnattachedDescribedProposals } from "@/lib/proposals/describe-sweep";
import { sweepProbeSchedule } from "@/lib/probes/dispatch";
import { drainTupleRepairs } from "@/lib/authz/tuple-repair";
import { orphanSweepMode, runOrphanTupleSweep } from "@/lib/authz/orphan-tuple-sweep";
import { sweepExpiredRateLimitBuckets } from "@/lib/rate-limit";
import { registerLoop, superviseLoop } from "@/lib/observability/heartbeats";
import { log } from "@/lib/observability/log";
import { convergeEnvStatuses } from "@/lib/reconcile/converge";
import { releaseStrandedAiHolds } from "@/lib/reconcile/ai-holds";
import { gcAuthzActivityLog, gcFleetActions, gcJobLogs, gcSupportCases } from "@/lib/reconcile/gc";
import { getHeartbeats, isDue, runTask } from "@/lib/reconcile/heartbeat";
import { reapExpiredEphemeralEnvs } from "@/lib/reconcile/reap";
import { releaseCancelledStateLocks } from "@/lib/reconcile/state-locks";

const llog = log.child({ component: "reconcile" });

/** Stable supervision id for this loop host (lib/observability/heartbeats.ts). */
export const RECONCILE_LOOP_ID = "reconcile";

/** How often the host wakes. Individual reconcilers gate themselves off their own interval below. */
const TICK_INTERVAL_MS = 60_000;

/** Per-reconciler effective cadence (min gap between runs), evaluated off the heartbeat clock. */
const INTERVALS = {
	"env-convergence": 60_000, // 1m  — cheap read + guarded CAS; keep stuck envs short-lived
	"ephemeral-reaper": 60_000, // 1m — expiry is time-sensitive
	"drift-schedule": 5 * 60_000, // 5m — the sweep itself self-gates per-env by tier cadence (hours)
	"probe-schedule": 2 * 60_000, // 2m — liveness is time-sensitive; the sweep self-gates per-env by
	//                                    tier cadence (prod 10m/staging 1h/dev 6h), so a tighter host
	//                                    tick keeps prod-outage detection near its 10m cadence floor.
	"gc-job-logs": 15 * 60_000, // 15m — bounded-batch retention GC; a backlog drains over passes
	"gc-fleet-actions": 15 * 60_000, // 15m
	"gc-authz-activity": 15 * 60_000, // 15m — bounded-batch retention GC for the governance/audit log
	// 1h — support cases 3 years after the matter closes (lib/retention/registry.ts). Hourly keeps a
	// case inside "up to 3 years" by a margin, and the sweep is paged and stops when drained.
	"gc-support-cases": 60 * 60_000,
	// 15m — two kinds of hold reach this sweep. A hold one of the four chat routes on the turn claim reserved is CLAIMED
	// (ADR 0003): it is released when its claim's 90 s lease goes silent or the attempt passes its
	// 15-minute bound (pass 1, C8), so it waits at most 90 s plus one gap between runs here (about
	// 17.5 minutes on this 60 s tick), and the next accept on its thread releases it sooner. Every
	// other hold (a support request with no thread, verify) is unclaimed and only becomes sweepable at
	// STRANDED_HOLD_AGE_MINUTES (60m, pass 2). The tick rate sets how long past those points a
	// stranded reservation keeps counting against the org, not whether it is found. Matched to the
	// GCs rather than tightened: it reclaims ~$0.10 at a time.
	"release-ai-holds": 15 * 60_000,
	// 1m — a mint request's poll window is 10m, so an uncollected ciphertext outlives its window by
	// at most about a minute (lib/kubeconfig-mint/sweep.ts).
	"kubeconfig-mint-sweep": 60_000,
	// 5m — a finished window is dead weight, never a wrong answer (a later hit lands in a new row), so
	// the cadence only bounds how many dead rows sit in rate_limit_buckets (lib/rate-limit.ts).
	"rate-limit-sweep": 5 * 60_000,
	// 15m — a connector pairing is dead an hour after its 15-minute window, and nothing in it is secret
	// (the code is stored hashed, the ids are public), so the cadence only bounds the dead rows
	// (lib/connectors/pairing-sweep.ts).
	"connector-pairing-sweep": 15 * 60_000,
	// 1h — a described proposal Create never attached is deleted inside its 24-hour window: the sweep
	// cuts at the window less this interval, so none is older than 24 hours while the loop runs
	// (lib/proposals/describe-sweep.ts).
	"described-proposal-sweep": DESCRIBED_PROPOSAL_SWEEP_MINUTES * 60_000,
	// 24h — draft retention is counted in days (discarded 24h, everything else 30 days), so a daily
	// pass keeps a discarded draft at most about two days. The silent claims it settles are a
	// backstop: every draft action settles its own row or scope first (lib/elench/drafts-sweep.ts).
	"elench-drafts-sweep": 24 * 60 * 60_000,
	// 1h — a фактура is due within five days of the payment (Art. 113(4) ЗДДС) and the operator is
	// paged at day 3, so an hourly retry leaves ample room; each retry reads Stripe once per owed
	// invoice (lib/billing/factura/sweeper.ts).
	"factura-sweep": 60 * 60_000,
	// 15m — a Paddle period's overage is claimed in the 6h before it ends (OVERAGE_LEAD_MS), so a
	// 15m gap gives each subscription ~24 chances, and an unconfirmed claim (STALE_CLAIM_MS, 15m) is
	// reconciled on the next run (lib/billing/paddle/overage-sweeper.ts).
	"paddle-overage-sweep": 15 * 60_000,
	// 24h — the `paddle_transaction` mirror backfill (#7672) lists the whole Paddle account, so it runs
	// rarely; the webhooks keep the mirror current in between (lib/billing/events/backfill.ts).
	"paddle-transaction-backfill": 24 * 60 * 60_000,
	// 1h — a local trial's reminder is owed 3 days before its end (TRIAL_ENDING_LEAD_MS), so an hourly
	// pass sends it within an hour of entering the window, and an "ended" notice within an hour of the
	// end; a failed send is retried next pass (lib/billing/trial/notices.ts).
	"trial-notice-sweep": 60 * 60_000,
	// 1h — gifted plan time (#7984): the 7-day and 1-day notices before a credit ends, the ended notice,
	// and the drop to Hobby. The windows are days wide, so an hourly pass lands each within the hour
	// (lib/gifts/notices.ts).
	"credit-notice-sweep": 60 * 60_000,
	// 10m — the gift notice outbox the sweep above writes is delivered by email (lib/gifts/notice-sender.ts).
	// It runs right after the sweep on the tick that writes a row, so a notice goes out on the pass that
	// owes it; the shorter cadence only bounds how long a failed send waits for its retry.
	"credit-notice-send": 10 * 60_000,
	// 1h — Enterprise activations (#8081): a contract starts on its start date, a pilot is told it ended
	// and returns its org to its previous plan after 7 days of grace. Dates are days apart, so an hourly
	// pass lands each within the hour (lib/enterprise-plan/sweep.ts).
	"enterprise-sweep": 60 * 60_000,
	// 1m — a cancelled job whose runner died holds its state lock until this releases it, and the
	// next job on that state object waits behind it: the wait is the drain window plus at most one
	// gap between runs here (lib/reconcile/state-locks.ts).
	"release-cancelled-state-locks": 60_000,
	// 1h — the daily cloud re-verify (alert catalogue #12): each pass re-verifies the connected accounts
	// the database says were last tested over a day ago, a bounded batch at a time
	// (lib/cloud-providers/reverify-sweep.ts). Hourly so a large fleet spreads across the day.
	"cloud-reverify": 60 * 60_000,
	// 5m — a GitOps credential refresher that never renewed is past waiting for 15 minutes after its
	// keys were recorded, so a 5-minute pass raises it within 20 (lib/alerts/gitops-credential-alerts.ts).
	"gitops-refresher-silence": 5 * 60_000,
	// 1h — the noisy-rule check compares the last hour with the 14 days before it
	// (lib/alerts/rule-stats.ts).
	"alerts-noisy-rules": 60 * 60_000,
	// 1m — an access change whose tuple write failed is not enforced until this repairs it, so it runs
	// every tick; a row is due a minute after its write at the earliest (lib/authz/tuple-repair.ts).
	"tuple-repair": 60_000,
	// 24h — tuples no grant row produces, counted (and, only when switched on, deleted a bounded number
	// at a time). It reads the whole tuple store, so it runs rarely (lib/authz/orphan-tuple-sweep.ts).
	"tuple-orphan-sweep": 24 * 60 * 60_000,
} as const;

declare global {
	var __alethiaReconcileLoop: ReturnType<typeof setInterval> | undefined;
}

/**
 * Start the supervised reconcile loop (idempotent across HMR/instances; a no-op without a database).
 * Mirrors startStaleJobRecovery — each app instance runs its own interval and every reconciler is
 * safe to run concurrently across instances.
 */
export function startReconcileLoop(): void {
	if (globalThis.__alethiaReconcileLoop) return;
	if (!process.env.ALETHIA_DATABASE_URL) return; // no DB configured yet

	registerLoop(RECONCILE_LOOP_ID, { intervalMs: TICK_INTERVAL_MS });
	globalThis.__alethiaReconcileLoop = setInterval(() => {
		void tick();
	}, TICK_INTERVAL_MS);
}

/**
 * Run one reconcile pass immediately — useful for tests + an on-demand converge after a known drop.
 * The whole pass is heartbeat-supervised at the loop level: `runTask` still isolates each reconciler
 * (a throw never aborts siblings), and after the pass we surface any sub-task currently in a FAILED
 * STATE (its most recent run errored and hasn't since recovered) as a loop-level error — so a
 * persistently-failing COLD reconciler (e.g. a 15m GC that errors) keeps the reconcile loop DEGRADED
 * across the intervening 60s ticks, instead of the next not-due tick silently re-stamping success and
 * hiding it. The independent heartbeat watcher (`startHeartbeatWatcher`), NOT this tick, raises the
 * throttled degraded alerts — so a dead reconcile loop can't mute alerting for every loop.
 */
export async function tick(now: Date = new Date()): Promise<void> {
	await superviseLoop(RECONCILE_LOOP_ID, async () => {
		const db = getServiceDb();

		// Env-status convergence backstop (B2a): settle envs stuck in-flight behind a terminal job.
		if (isDue("env-convergence", INTERVALS["env-convergence"], now)) {
			await runTask("env-convergence", () => convergeEnvStatuses(db));
		}
		// Ephemeral-env reaper: enqueue DESTROY for expired ephemeral envs (idempotent + reconvergent).
		if (isDue("ephemeral-reaper", INTERVALS["ephemeral-reaper"], now)) {
			await runTask("ephemeral-reaper", () => reapExpiredEphemeralEnvs(db, now));
		}
		// Periodic drift scheduler ("keep proving it"): enqueue DETECT_DRIFT per due ACTIVE env.
		// `now` decides whether this tick RUNS — in-memory scheduling, where this replica's clock is
		// the right one. It is deliberately NOT passed down: the sweep measures its cadence against
		// DB-stamped `jobs.created_at`, so it reads the database's clock instead. See lib/db/now.ts.
		if (isDue("drift-schedule", INTERVALS["drift-schedule"], now)) {
			await runTask("drift-schedule", () => sweepDriftSchedule());
		}
		// Periodic liveness prober (BYOC B2 — "is it still up?"): enqueue PROBE_CLUSTER per due
		// ACTIVE env. Cloned from the drift scheduler; self-gates per-env by its tighter tier cadence.
		// Same clock contract as drift — the sweep sources its own from the database.
		if (isDue("probe-schedule", INTERVALS["probe-schedule"], now)) {
			await runTask("probe-schedule", () => sweepProbeSchedule());
		}
		// Retention GC (best-effort, bounded batch): job_logs + fleet_actions ledger + authz activity log.
		if (isDue("gc-job-logs", INTERVALS["gc-job-logs"], now)) {
			await runTask("gc-job-logs", () => gcJobLogs(db));
		}
		if (isDue("gc-fleet-actions", INTERVALS["gc-fleet-actions"], now)) {
			await runTask("gc-fleet-actions", () => gcFleetActions(db));
		}
		if (isDue("gc-authz-activity", INTERVALS["gc-authz-activity"], now)) {
			await runTask("gc-authz-activity", () => gcAuthzActivityLog(db));
		}
		if (isDue("gc-support-cases", INTERVALS["gc-support-cases"], now)) {
			await runTask("gc-support-cases", () => gcSupportCases(db));
		}
		// Release AI budget holds whose reconciling write never landed (#2683). Not retention — the
		// row stays; only the reserved credits are released, so the org stops being billed-in-effect
		// for a turn that was never recorded.
		if (isDue("release-ai-holds", INTERVALS["release-ai-holds"], now)) {
			await runTask("release-ai-holds", () => releaseStrandedAiHolds(db));
		}
		// Cancelled-job state locks (#7387): release the lock of a CANCELLED job past its drain window
		// whose runner never reported terminal, so the next job on that state object can be claimed.
		if (isDue("release-cancelled-state-locks", INTERVALS["release-cancelled-state-locks"], now)) {
			await runTask("release-cancelled-state-locks", () => releaseCancelledStateLocks(db));
		}
		// Kubeconfig mint expiry (#5281): null the ciphertext of every mint past its poll window, cancel
		// its job if no runner has claimed it, and delete rows one window after that.
		if (isDue("kubeconfig-mint-sweep", INTERVALS["kubeconfig-mint-sweep"], now)) {
			await runTask("kubeconfig-mint-sweep", () => sweepExpiredKubeconfigMints(db));
		}
		// Rate-limit bucket expiry (#5309): delete every lib/rate-limit.ts window that has ended.
		if (isDue("rate-limit-sweep", INTERVALS["rate-limit-sweep"], now)) {
			await runTask("rate-limit-sweep", () => sweepExpiredRateLimitBuckets(db));
		}
		// Daily cloud re-verify: a role or trust changed in the cloud raises "Cloud account failing".
		if (isDue("cloud-reverify", INTERVALS["cloud-reverify"], now)) {
			await runTask("cloud-reverify", () => sweepCloudReverify(db));
		}
		// A GitOps credential refresher that never renewed raises "GitOps credential needs attention".
		if (isDue("gitops-refresher-silence", INTERVALS["gitops-refresher-silence"], now)) {
			await runTask("gitops-refresher-silence", async () => ({ raised: await sweepSilentRefreshers(db) }));
		}
		// A rule that sent far more than usual in the last hour raises "Rule is noisy"; one that calmed
		// down resolves it.
		if (isDue("alerts-noisy-rules", INTERVALS["alerts-noisy-rules"], now)) {
			await runTask("alerts-noisy-rules", async () => ({ noisy: await checkNoisyRules(db) }));
		}
		// The durable tuple-repair queue: re-run the reconcile of every access change whose tuples a
		// committed write left wrong, until it succeeds.
		if (isDue("tuple-repair", INTERVALS["tuple-repair"], now)) {
			await runTask("tuple-repair", () => drainTupleRepairs(db));
		}
		// Orphan tuples: off unless ALETHIA_TUPLE_ORPHAN_SWEEP is `count` or `delete`.
		if (orphanSweepMode() !== "off" && isDue("tuple-orphan-sweep", INTERVALS["tuple-orphan-sweep"], now)) {
			await runTask("tuple-orphan-sweep", () => runOrphanTupleSweep());
		}
		// Connector pairing expiry: delete pairings an hour past their redeem window.
		if (isDue("connector-pairing-sweep", INTERVALS["connector-pairing-sweep"], now)) {
			await runTask("connector-pairing-sweep", () => sweepExpiredPairings(db));
		}
		// Described proposals (Describe it): delete the unattached ones past their 24-hour window.
		if (isDue("described-proposal-sweep", INTERVALS["described-proposal-sweep"], now)) {
			await runTask("described-proposal-sweep", () => sweepUnattachedDescribedProposals(db));
		}
		// Elench drafts retention (ADR 0001 §9): settle silent claims, then delete discarded drafts
		// past 24h and drafts unwritten for 30 days. Never deletes a `sending` row.
		if (isDue("elench-drafts-sweep", INTERVALS["elench-drafts-sweep"], now)) {
			await runTask("elench-drafts-sweep", () => sweepElenchDrafts(db));
		}
		// Invoice document retries through the port (#7369, #7972): on Alethia's hosted instance,
		// re-issue every owed фактура, page the operator by day 3 of the Art. 113(4) window, and render
		// credit-note PDFs whose upload failed; the community default sweeps nothing. Billing-only: a
		// console without Stripe configured has no invoices to sweep.
		if (stripeSecretKey() && isDue("factura-sweep", INTERVALS["factura-sweep"], now)) {
			await runTask("factura-sweep", async () => {
				const { retried, paged } = await getInvoiceDocuments().sweep(now);
				return { retried, paged };
			});
		}
		// Paddle overage (L5): post each Paddle subscription's runner-minute overage once per period,
		// ~6h before it ends, and reconcile unconfirmed charges. Off unless ALETHIA_PADDLE_OVERAGE_SWEEP=1
		// and Paddle is configured.
		if (paddleOverageSweepEnabled() && isDue("paddle-overage-sweep", INTERVALS["paddle-overage-sweep"], now)) {
			await runTask("paddle-overage-sweep", () => runPaddleOverageSweep(now));
		}
		// The Paddle transaction mirror backfill (#7672): mirror what the webhooks missed. Off unless
		// ALETHIA_PADDLE_TRANSACTION_BACKFILL=1 and Paddle is configured.
		if (
			paddleTransactionBackfillEnabled() &&
			isDue("paddle-transaction-backfill", INTERVALS["paddle-transaction-backfill"], now)
		) {
			await runTask("paddle-transaction-backfill", () => runPaddleTransactionBackfill());
		}
		// Local-trial emails: the reminder 3 days before a provider-less (Paddle-era) trial ends, and the
		// notice once it has, each claimed once per trial. A console with no local trials selects nothing.
		if (isDue("trial-notice-sweep", INTERVALS["trial-notice-sweep"], now)) {
			await runTask("trial-notice-sweep", () => runTrialNoticeSweep(now));
		}
		// Gifted plan time: write the due notices to the outbox and end credits that ran out. A console
		// with no gifts or passes selects nothing.
		if (isDue("credit-notice-sweep", INTERVALS["credit-notice-sweep"], now)) {
			await runTask("credit-notice-sweep", () => runCreditNoticeSweep(now));
		}
		// …and deliver the notices that sweep wrote: each once, to the org's owners and billing admins.
		if (isDue("credit-notice-send", INTERVALS["credit-notice-send"], now)) {
			await runTask("credit-notice-send", () => runCreditNoticeSend(now));
		}
		// Enterprise activations: start contracts on their start date, end pilots that ran out.
		if (isDue("enterprise-sweep", INTERVALS["enterprise-sweep"], now)) {
			await runTask("enterprise-sweep", () => runEnterpriseSweep(now));
		}

		// Bubble any reconciler currently in a FAILED STATE up to the loop heartbeat (runTask already
		// recorded + isolated it per-task). "Failed state" = the task's most recent run errored and it
		// hasn't succeeded since — NOT merely "failed this tick". This latches a persistently-broken COLD
		// task (e.g. a 15m GC erroring) so the reconcile loop stays DEGRADED across the ~15 intervening
		// 60s ticks (where the task isn't due) until it next succeeds, instead of those not-due ticks
		// re-stamping the loop healthy and hiding the breakage. A transient one-off failure self-heals on
		// the task's next successful run. Never aborts a sibling in the same tick.
		const failed = getHeartbeats().filter(
			(h) =>
				h.lastErrorAt &&
				(!h.lastSuccessAt ||
					new Date(h.lastErrorAt).getTime() > new Date(h.lastSuccessAt).getTime()),
		);
		if (failed.length > 0) {
			throw new Error(
				`reconcile: ${failed.map((h) => h.task).join(", ")} in failed state (last run errored)`,
			);
		}
		llog.debug("reconcile tick complete");
	});
}
