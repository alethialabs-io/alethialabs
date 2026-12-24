// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The JOB state machine (`jobs.status`, enum `provision_job_status`) in the shared table shape
// (./table.ts). PX-L5a (#9387), ruling D6.
//
// Until this table the machine was implicit: the union of the places that write `jobs.status`. Most of
// those writes are SQL — `claim_next_job`, `update_job_status`, `recover_stale_jobs` in
// lib/db/programmables.sql — and the rest are guarded drizzle updates (the cancel, the claim-time
// failure, two sweeps). This table names each of those moves as an event. It does not replace the SQL:
// a SQL function's guard stays what enforces its move in the database. What holds the two together:
//
//   * the write-site census (scripts/exercise/state-census.mjs, DECLARED) reads every write of the
//     column and fails a guarded write whose from → to is no event here, or a drizzle write that names
//     an event's `to` without the same event's `from`;
//   * `JOB_EVENT_WRITERS` below names the function that performs each event, and the pure model test
//     (tests/exercise/state/job-model.test.ts) checks it against the census: every write site of the
//     column is named here, every name here is a write site, and a site's targets are its events' targets;
//   * the database tier (tests/integration/exercise-state-job.test.ts) drives the real SQL functions and
//     checks each observed move against this table.

import { type ProvisionJobStatus, provisionJobStatus } from "@/lib/db/schema/enums";
import { defineMachine, type StateMachine, type TransitionTable } from "./table";

/** Why a job changes status. */
export type JobEvent =
	| "claim"
	| "refuseAtClaim"
	| "failAtClaim"
	| "reportProcessing"
	| "reportSuccess"
	| "reportFailed"
	| "reportCancelled"
	| "cancel"
	| "expire"
	| "recoverRequeue"
	| "recoverFail";

/**
 * The events. A runner's report may repeat the terminal status it already wrote (`update_job_status`
 * accepts a same-status re-post so a second CANCELLED post can merge its orphan-risk metadata), so the
 * report events carry their own terminal state in their from-set: a self-move, never a way out.
 *
 * The runner reports are declared from CLAIMED and PROCESSING. `update_job_status`'s own guard is
 * wider — any non-terminal status — but it also requires `runner_id = p_runner_id`, and `runner_id`
 * is set only by `claim_next_job` (with CLAIMED) and cleared by `recover_stale_jobs` (with QUEUED), so
 * a QUEUED row never carries the runner that could report on it. The database tier checks this.
 */
export const JOB_EVENTS = {
	// claim_next_job: the runner takes a QUEUED job.
	claim: { from: ["QUEUED"], to: "CLAIMED" },
	// claim_next_job: a lapsed org's own runner is offered a job nobody else could run, so it is failed
	// with the reason the console shows instead of being handed out.
	refuseAtClaim: { from: ["QUEUED"], to: "FAILED" },
	// lib/jobs/fail-at-claim.ts: the claim route refuses what it just claimed (a bad snapshot signature,
	// a missing capability, a refused token handoff), only while it is still CLAIMED by that runner.
	failAtClaim: { from: ["CLAIMED"], to: "FAILED" },
	// update_job_status: the runner's reports.
	reportProcessing: { from: ["CLAIMED", "PROCESSING"], to: "PROCESSING" },
	reportSuccess: { from: ["CLAIMED", "PROCESSING", "SUCCESS"], to: "SUCCESS" },
	reportFailed: { from: ["CLAIMED", "PROCESSING", "FAILED"], to: "FAILED" },
	reportCancelled: { from: ["CLAIMED", "PROCESSING", "CANCELLED"], to: "CANCELLED" },
	// lib/jobs/cancel.ts and break-glass: a person cancels a job that has not ended.
	cancel: { from: ["QUEUED", "CLAIMED", "PROCESSING"], to: "CANCELLED" },
	// The system withdraws a job nobody claimed in time (a lifecycle job whose environment moved on, an
	// expired kubeconfig mint, the queued jobs of an organization being deleted).
	expire: { from: ["QUEUED"], to: "CANCELLED" },
	// recover_stale_jobs: a dead or stalled runner's job goes back to the queue...
	recoverRequeue: { from: ["CLAIMED", "PROCESSING"], to: "QUEUED" },
	// ...or, at the attempts cap or once its apply started (#5162), fails for reconciliation. It keeps
	// runner_id, and the runner may still be running it: see RUNNER_STOP_EVENTS (#9468).
	recoverFail: { from: ["CLAIMED", "PROCESSING"], to: "FAILED" },
} as const satisfies TransitionTable<ProvisionJobStatus, JobEvent>;

/** The states no event leaves. */
export const JOB_TERMINAL = ["SUCCESS", "FAILED", "CANCELLED"] as const satisfies readonly ProvisionJobStatus[];

/** The states in which a job is in flight. */
export const JOB_IN_FLIGHT = ["QUEUED", "CLAIMED", "PROCESSING"] as const satisfies readonly ProvisionJobStatus[];

/** The job machine. A job is inserted QUEUED (the column default) and ends in one of three terminal states. */
export const JOB_MACHINE: StateMachine<ProvisionJobStatus, JobEvent> = defineMachine({
	name: "job (jobs.status)",
	states: provisionJobStatus.enumValues,
	initial: ["QUEUED"],
	terminal: JOB_TERMINAL,
	table: JOB_EVENTS,
});

/**
 * The function that performs each event: a SQL function of lib/db/programmables.sql or a TypeScript
 * function, by the name the census gives its write site (`file › function`). The model test holds
 * this to the census in both directions.
 */
export const JOB_EVENT_WRITERS = {
	claim: ["claim_next_job"],
	refuseAtClaim: ["claim_next_job"],
	failAtClaim: ["failClaimedJob"],
	reportProcessing: ["update_job_status"],
	reportSuccess: ["update_job_status"],
	reportFailed: ["update_job_status"],
	reportCancelled: ["update_job_status"],
	cancel: ["cancelJobAs", "cancelJobBg"],
	expire: ["expireUnclaimedLifecycleJobs", "sweepExpiredKubeconfigMints", "withdrawQueuedJob", "withdrawQueuedJobsOf"],
	recoverRequeue: ["recover_stale_jobs"],
	recoverFail: ["recover_stale_jobs"],
} as const satisfies { readonly [K in JobEvent]: readonly string[] };

/**
 * The events by which the console ends a job a runner may still be running, keeping its `runner_id`
 * (#9468). For each, the heartbeat returns the job to that runner among the jobs it must stop
 * (lib/jobs/runner-stop.ts), and the runner tears it down as it does a cancel; and a later report of
 * an outcome, or that the apply started, is recorded as a late report and flags orphan risk
 * (`update_job_status`). The claim route's own refusal (`failAtClaim`) is not one: it answers the
 * claim itself, so the runner never starts the job.
 */
export const RUNNER_STOP_EVENTS = ["cancel", "recoverFail"] as const satisfies readonly JobEvent[];

/** The status a runner may report, and the event each report is. */
export const RUNNER_REPORT_EVENTS = {
	PROCESSING: "reportProcessing",
	SUCCESS: "reportSuccess",
	FAILED: "reportFailed",
	CANCELLED: "reportCancelled",
} as const satisfies Partial<Record<ProvisionJobStatus, JobEvent>>;

/** A status a runner may report. */
export type RunnerReportStatus = keyof typeof RUNNER_REPORT_EVENTS;

/** The statuses a runner may report, in declaration order. */
export const RUNNER_REPORT_STATUSES: readonly RunnerReportStatus[] = ["PROCESSING", "SUCCESS", "FAILED", "CANCELLED"];

/** Whether `value` is a status a runner may report. */
export function isRunnerReportStatus(value: unknown): value is RunnerReportStatus {
	return RUNNER_REPORT_STATUSES.some((s) => s === value);
}
