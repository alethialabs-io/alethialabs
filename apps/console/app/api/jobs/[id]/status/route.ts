// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { and, eq, isNull, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import {
	finalizeDeployment,
	setIacSourceStatus,
} from "@/lib/jobs/finalize-deployment";
import { finalizeChartScan } from "@/lib/addons/chart-scan-finalize";
import { finalizeIacScan } from "@/lib/addons/iac-scan-finalize";
import {
	enqueueBuildAfterProvision,
	enqueueDeployAfterBuild,
	finalizeBuild,
} from "@/lib/jobs/finalize-build";
import {
	recordDriftPosture,
	recordFabricDriftPosture,
} from "@/lib/drift/posture";
import { recordEnvironmentCost } from "@/lib/cost/record-environment-cost";
import {
	advancePromotionOnPlan,
	finalizePromotionOnDeploy,
} from "@/lib/promotions/lifecycle";
import { recordJobFailed } from "@/lib/jobs/job-failed";
import { settleEnvForCancelledJob } from "@/lib/jobs/settle-env";
import { canBackPromotion, settlePromotionForJob } from "@/lib/promotions/settle";
import { recordProbeResult } from "@/lib/probes/persistence";
import { notifyIfClusterNewlyMissing, observationBeforeReading } from "@/lib/clusters/missing";
import { maybeAutoHeal } from "@/lib/reconcile/auto-heal";
import {
	recordAddonHealth,
	recordSecurityPosture,
} from "@/lib/addons/inspection-persistence";
import { captureServer } from "@/lib/analytics/server";
import { destroyPlanFileDigest, receiptPlanDigest } from "@/lib/approvals/plan-binding";
import { anchorReceipt } from "@/lib/evidence/receipt-anchor";
import { gitopsStatusReportSchema } from "@/lib/gitops/deploy-status";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { applyDriftScan } from "@/lib/alerts/drift-alerts";
import { resolveJobSuccess } from "@/lib/alerts/job-failure";
import { resolveAlertSafe } from "@/lib/alerts/lifecycle";
import { checkRunnerMinutesThreshold } from "@/lib/billing/runner-minutes-alert";
import { reportJobUsageOnce } from "@/lib/billing/meter";
import { getServiceDb } from "@/lib/db";
import {
	type EnvTransitionContext,
	planSuccessContext,
	readEnvFootprint,
	transitionEnv,
} from "@/lib/db/env-status";
import { JOB_NOT_OWNED_SQLSTATE, pgErrorCode } from "@/lib/db/pg-error";
import { jobs, projectEnvironments } from "@/lib/db/schema";
import { recordTerminalJobEngine } from "@/lib/iac-engine/terminal";
import { scrubExecutionMetadata } from "@/lib/jobs/scrub-metadata";
import { releaseStateLocksForJob } from "@/lib/runners/state-lock";
import { isPullRequestPlanJob, recordPullRequestPlanOutcome } from "@/lib/git/pr-loop/plan-outcome";
import { advanceAfterDesignFile, advanceAfterPlan } from "@/lib/git/pr-loop/advance";
import { advanceAfterProposalRender } from "@/lib/git/pr-loop/proposal";
import { advanceAfterChangeRender } from "@/lib/git/change-pr/change-pr";
import { refreshSyncCheckAfterJob } from "@/lib/git/sync/refresh";
import { advanceAfterSyncDesignFile, advanceSyncAfterPlan } from "@/lib/git/sync/sync";
import { recordGitHubDeployment } from "@/lib/git/deployments/record";
import { advanceAfterRescan } from "@/lib/git/rescan/rescan";
import { reconcileChangePullRequest } from "@/lib/git/change-conflict/reconcile";
import { log } from "@/lib/observability/log";
import { outcomeFromStatus, recordProvision } from "@/lib/observability/metrics";
import { recordJobOutcome } from "@/lib/events/job-outcome";
import { markJobSpan } from "@/lib/observability/trace";
import { verifyRunnerToken } from "@/lib/runners/auth";
import { isRunnerReportStatus, RUNNER_REPORT_EVENTS, RUNNER_REPORT_STATUSES } from "@/lib/state-machines/job";

export async function PUT(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const { runnerId, tokenHash, error: authError } =
		await verifyRunnerToken(req);
	if (authError) return authError;

	const { id: jobId } = await params;
	const jlog = log.child({
		component: "job-status",
		job_id: jobId,
		runner_id: runnerId,
	});

	try {
		const { status, error_message, execution_metadata } = await req.json();

		if (!status) {
			return NextResponse.json(
				{ error: "status is required" },
				{ status: 400 },
			);
		}

		// A runner's report is one of the job machine's report events (lib/state-machines/job.ts); the
		// statuses it may post are that table's, not a list kept here. update_job_status enforces the
		// event's from-set in the database.
		if (!isRunnerReportStatus(status)) {
			return NextResponse.json(
				{ error: `status must be one of: ${RUNNER_REPORT_STATUSES.join(", ")}` },
				{ status: 400 },
			);
		}
		const event = RUNNER_REPORT_EVENTS[status];

		// Ingest-side secret gate (console's OWN trust boundary — the runner's scrub cannot be
		// relied on: legacy / mid-rollout / self-registered runners post whatever they want, and
		// update_job_status jsonb-merges execution_metadata verbatim into the jobs row). Drop any
		// credential-named key (password/token/kubeconfig/private_key/…) from the blob BEFORE the
		// RPC; `plan_result` subtrees are exempt from descent (raw tofu plan attribute keys
		// legitimately collide) — see lib/jobs/scrub-metadata.ts. A non-empty drop list means a
		// runner posted secret material — refuse-and-log, never persist.
		const droppedSecretKeys = scrubExecutionMetadata(execution_metadata);
		if (droppedSecretKeys.length > 0) {
			jlog.warn("dropped secret-bearing execution_metadata key(s) at ingest", {
				dropped: droppedSecretKeys,
			});
		}

		// Rekor anchor (#885): the runner produced + ed25519-signed the receipt; NOW that it has
		// landed (authenticated), the console anchors its digest in a transparency log so the
		// receipt is offline-verifiable by a third party. Console-side keeps submission + any
		// private-log credentials out of the untrusted runner sandbox. FAIL-OPEN: anchoring is
		// additive evidence — it must never block or corrupt a job report, so it runs opt-in
		// (ALETHIA_REKOR_ANCHOR_ENABLED) and any failure just leaves the receipt unanchored.
		if (execution_metadata?.verify_receipt) {
			try {
				const anchor = await anchorReceipt(execution_metadata.verify_receipt);
				if (anchor) execution_metadata.verify_receipt.rekor = anchor;
			} catch (err) {
				jlog.error("rekor anchoring threw unexpectedly (fail-open)", { err });
			}
		}

		const db = getServiceDb();

		const [updateRow] = await db.execute<{ applied: boolean }>(
			sql`select update_job_status(${runnerId}::uuid, ${tokenHash}, ${jobId}::uuid, ${status}, ${error_message || null}, ${execution_metadata ? JSON.stringify(execution_metadata) : null}::jsonb) as applied`,
		);
		// A terminal post means this runner's tofu process has EXITED — cleanly or not. That is the only
		// moment the control plane can know no writer is left on the state, so it is the only safe moment
		// to release a lock tofu never unlocked itself (killed by a cancel, an OOM, a crash). Fires on the
		// rejected path too: a runner reporting FAILED into an already-CANCELLED job is still a runner
		// that has stopped. Housekeeping — it must never sink the report, hence the catch.
		if (status === "SUCCESS" || status === "FAILED" || status === "CANCELLED") {
			const released = await releaseStateLocksForJob(jobId).catch((err) => {
				jlog.error("failed to release state locks for terminal job", { err });
				return 0;
			});
			if (released > 0) {
				jlog.warn("released a state lock its terminal job never unlocked (tofu was killed)", {
					released,
					job_status: status,
				});
			}
		}

		// FALSE = the update was a no-op because the job is already terminal in a DIFFERENT state
		// (e.g. the console cancelled it while this callback was in flight). The DB status is
		// authoritative, so skip ALL terminal side-effects — env→ACTIVE via finalizeDeployment, the
		// success alert, usage billing — that would otherwise run off the stale request `status` and
		// resurrect/bill a cancelled job. (A same-status re-post applies, so the runner's CANCELLED
		// teardown post still flows through below with its orphan_risk metadata; a DIFFERENT-status
		// late report no longer loses its metadata either — update_job_status merges it out-of-band
		// under `late_report` rather than discarding the whole UPDATE row.)
		if (!updateRow?.applied) {
			jlog.info("job-status callback was a no-op (job already terminal); skipping side-effects", {
				attempted_status: status,
				event,
			});
			return NextResponse.json({ success: true, applied: false });
		}

		if (
			status === "PROCESSING" ||
			status === "SUCCESS" ||
			status === "FAILED" ||
			status === "CANCELLED"
		) {
			const [job] = await db
				.select({
					job_type: jobs.job_type,
					project_id: jobs.project_id,
					environment_id: jobs.environment_id,
					org_id: jobs.org_id,
					user_id: jobs.user_id,
					cloud_identity_id: jobs.cloud_identity_id,
					config_snapshot: jobs.config_snapshot,
					execution_metadata: jobs.execution_metadata,
					destroy_plan: jobs.destroy_plan,
					approval_id: jobs.approval_id,
					idempotency_key: jobs.idempotency_key,
					provider: jobs.provider,
					traceparent: jobs.traceparent,
					created_at: jobs.created_at,
					claimed_at: jobs.claimed_at,
				})
				.from(jobs)
				.where(eq(jobs.id, jobId))
				.limit(1);

			// A succeeded PLAN records the digest of the plan file it produced, from its verify receipt,
			// on the row: what a DEPLOY of this plan copies, and what the applying runner checks the
			// downloaded plan against (lib/approvals/plan-binding.ts). Stamped once. A failure leaves the
			// column empty, and the DEPLOY then reads the same digest from the receipt.
			//
			// A destroy-mode plan has no verify receipt: its digest is the one the runner recorded for the
			// plan file it stored (#7455). There is no fallback for it, so a failed stamp leaves the destroy
			// plan with no digest, and a destroy cannot be approved against it — the closed direction.
			const planDigest =
				job && status === "SUCCESS" && job.job_type === "PLAN"
					? job.destroy_plan
						? destroyPlanFileDigest(job.execution_metadata)
						: receiptPlanDigest(job.execution_metadata)
					: null;
			if (planDigest) {
				await db
					.update(jobs)
					.set({ plan_sha256: planDigest })
					.where(and(eq(jobs.id, jobId), isNull(jobs.plan_sha256)))
					.catch((err: unknown) => {
						jlog.error("failed to record the plan digest on the plan job", { err });
					});
			}

			// How the job ended, as Alethia's row in the Activity log (#10688, A-33): written now that the
			// job row is terminal, from the job row alone (never this request's body), once per (job,
			// outcome) so a retried post writes nothing twice. A lost write is counted and never fails this
			// report (lib/events/job-outcome.ts).
			if (job && (status === "SUCCESS" || status === "FAILED" || status === "CANCELLED")) {
				await recordJobOutcome({ id: jobId, ...job }, status, planDigest);
			}

			// The OpenTofu engine (IAC-P2f, docs/design/iac-engine-selection.md §3.2, §4.2): a terminal
			// state-writing job raises its environment's engine ratchet to the engine that wrote state —
			// failed and cancelled ones too, since an apply that died part-way may already have written
			// it — and a job that ran on an out-of-support, flagged or untested engine gets its one
			// `iac_engine.warning` audit row. Best-effort: it never fails the runner's status report.
			if (job && (status === "SUCCESS" || status === "FAILED" || status === "CANCELLED")) {
				await recordTerminalJobEngine(
					db,
					{
						id: jobId,
						job_type: job.job_type,
						project_id: job.project_id,
						environment_id: job.environment_id,
						user_id: job.user_id,
						execution_metadata: job.execution_metadata,
					},
					jlog,
				);
			}

			// Telemetry (no-op unless an OTLP endpoint is configured): on a terminal status,
			// record the provision duration + outcome (low-cardinality provider/job_type/outcome
			// labels — NEVER job_id/trace_id/env_id) and emit the console's "callback" span so
			// the terminal hop joins the same distributed trace as the runner's stage spans.
			if (
				job &&
				(status === "SUCCESS" || status === "FAILED" || status === "CANCELLED")
			) {
				const startedAt = job.claimed_at ?? job.created_at;
				const outcome = outcomeFromStatus(status);
				recordProvision({
					provider: job.provider,
					jobType: job.job_type,
					outcome,
					seconds: (Date.now() - startedAt.getTime()) / 1000,
				});
				markJobSpan("console.job.callback", job.traceparent, {
					"alethia.job_id": jobId,
					"alethia.job_type": job.job_type,
					provider: job.provider ?? "unknown",
					outcome,
				});
			}

			// Cancelled (torn down mid-flight by the runner after a user cancel). Alert on the
			// cancellation, and — when the runner flagged orphan risk (apply was interrupted) —
			// raise a distinct, higher-severity alert so an operator reconciles cloud vs state. The
			// environment is settled just below (settleEnvForCancelledJob).
			if (job?.org_id && status === "CANCELLED") {
				const orphanRisk = job.execution_metadata?.orphan_risk === true;
				emitAlertEventSafe(job.org_id, "system.job.cancelled", {
					title: `Job cancelled: ${job.job_type}`,
					summary: error_message || undefined,
					severity: "warning",
					job_id: jobId,
					job_type: job.job_type,
					project_id: job.project_id ?? undefined,
				});
				if (orphanRisk) {
					// Event only, one alert per interrupted job: a person reconciles it and resolves it.
					emitAlertEventSafe(job.org_id, "system.project.orphan_risk", {
						title: "Possible orphaned resources after cancel",
						summary:
							"An apply was interrupted mid-flight; cloud resources may exist outside tofu state and need reconciliation.",
						severity: "critical",
						job_id: jobId,
						job_type: job.job_type,
						project_id: job.project_id ?? undefined,
						environment_id: job.environment_id ?? undefined,
						subject_key: `job:${jobId}`,
					});
				}
			}

			// A cancelled lifecycle job's environment leaves the in-flight status its enqueue set (#9519),
			// through the env-status CAS: a cancelled DEPLOY or DESTROY may have applied part of its change,
			// so it settles FAILED (needs attention); a read-only PLAN rests where its footprint says. A lost
			// race (the env already moved on) is logged inside transitionEnv and never throws. The
			// console's own cancel of a job no runner held settled it already (lib/jobs/cancel.ts).
			if (job && status === "CANCELLED") {
				await settleEnvForCancelledJob(db, jobId, "runnerCancelled").catch((err) =>
					jlog.error("settle env on cancel error", { err }),
				);
			}

			// Ops alerts (free in core): job start, terminal state, project destroy.
			if (job?.org_id && status === "PROCESSING") {
				emitAlertEventSafe(job.org_id, "system.job.started", {
					title: `Job started: ${job.job_type}`,
					severity: "info",
					job_id: jobId,
					job_type: job.job_type,
					project_id: job.project_id ?? undefined,
				});
			}
			if (job?.org_id && (status === "SUCCESS" || status === "FAILED")) {
				const base = {
					job_id: jobId,
					job_type: job.job_type,
					project_id: job.project_id ?? undefined,
					environment_id: job.environment_id ?? undefined,
				};
				// Legacy terminal DEPLOY event hook. The server analytics boundary deliberately no-ops
				// it because this callback cannot prove the browser user's analytics consent. The
				// tenant-scoped job record and alert remain the source of truth.
				if (job.job_type === "DEPLOY") {
					void captureServer(
						job.user_id ?? job.org_id,
						status === "SUCCESS" ? "deploy_succeeded" : "deploy_failed",
						job.org_id,
						{ job_id: jobId, provider: job.provider ?? undefined },
					);
				}
				// A finished job adds to the period's managed runner minutes: crossing 80% or 100% of the
				// included minutes is told once (lib/billing/runner-minutes-alert.ts). Best-effort.
				void checkRunnerMinutesThreshold(job.org_id);
				// FAILED's alerts are raised by recordJobFailed below, with the rest of a failure's side
				// effects — the same helper the claim-time refusals call.
				if (status === "SUCCESS") {
					// "Deploy succeeded" is a notice (lib/alerts/signals.ts): told to the rules that ask, never
					// an alert. Only a DEPLOY tells it — the catalogue names it a deploy, and a probe, a drift
					// scan or a plan succeeding every few minutes is not news to anyone.
					if (job.job_type === "DEPLOY") {
						emitAlertEventSafe(job.org_id, "system.job.succeeded", {
							title: "Deploy succeeded",
							severity: "info",
							...base,
						});
					}
					// The next success of a lifecycle job resolves its type's failure on the environment
					// (and a deploy or destroy ends "Cluster missing"; a destroy, "Auto-teardown gave up").
					resolveJobSuccess({
						orgId: job.org_id,
						jobType: job.job_type,
						environmentId: job.environment_id ?? null,
						pullRequestPlan: isPullRequestPlanJob(job),
					});
					if (job.job_type === "DESTROY") {
						emitAlertEventSafe(job.org_id, "system.project.destroyed", {
							title: "Project destroyed",
							severity: "warning",
							...base,
						});
					}
				}
			}

			// A FAILED terminal: the alerts, the env CAS, the BYO IaC source, the promotion and a scan's
			// result row — ONE helper (lib/jobs/job-failed.ts), in the order this route always ran them,
			// shared with the claim route's refusals so every failed job leaves the same state.
			if (job && status === "FAILED") {
				await recordJobFailed(db, jobId, job, error_message || null, jlog);
			}

			// A pull request's candidate PLAN (#6879) plans a design that is not stored, so it is not the
			// environment's plan: its end moves its `git_pr_plans` row, never the environment's status, its
			// cost or a promotion. A failure was recorded by recordJobFailed above.
			const pullRequestPlan = job ? isPullRequestPlanJob(job) : false;
			if (job && pullRequestPlan && status === "SUCCESS") {
				// The digest the plan stamp above reads: a candidate plan is never a destroy plan.
				await recordPullRequestPlanOutcome(
					jobId,
					job,
					"SUCCESS",
					receiptPlanDigest(job.execution_metadata),
				).catch((err) => jlog.error("record pull request plan outcome error", { err }));
			} else if (job && pullRequestPlan && status === "CANCELLED") {
				await recordPullRequestPlanOutcome(jobId, job, "CANCELLED", null).catch((err) =>
					jlog.error("record pull request plan outcome error", { err }),
				);
			} else if (job && status === "CANCELLED" && canBackPromotion(job.job_type)) {
				// A promotion's PLAN or DEPLOY its runner reports CANCELLED ends the promotion with it, so it
				// stops holding its target's slot (#9492). The console's own cancel already settled it
				// (lib/jobs/cancel.ts); this covers a runner that cancels on its own, and is a no-op otherwise.
				await settlePromotionForJob(jobId, "CANCELLED").catch((err) =>
					jlog.error("cancel promotion error", { err }),
				);
			}
			// Move the pull request's check forward when one of the loop's jobs ended: a DESIGN_FILE
			// job queues the candidate plans, a candidate plan completes the check once every
			// environment has an answer. Best-effort: a GitHub hiccup must not fail a runner callback.
			// A FAILED one was advanced by recordJobFailed above, which the claim-time refusals share (#8417).
			if (job && (status === "SUCCESS" || status === "CANCELLED")) {
				if (pullRequestPlan) {
					await advanceAfterPlan(job).catch((err) => jlog.error("advance pull request check error", { err }));
				} else if (job.job_type === "PLAN") {
					// A plan the sync after a merge queued: its end requests the deploy's approval (GIT-G6).
					await advanceSyncAfterPlan({ ...job, id: jobId }, status).catch((err) =>
						jlog.error("request merge sync approval error", { err }),
					);
				} else if (job.job_type === "DESIGN_FILE") {
					await advanceAfterDesignFile(job, status).catch((err) =>
						jlog.error("advance pull request design plan error", { err }),
					);
					await advanceAfterProposalRender(job, status).catch((err) =>
						jlog.error("open proposal pull request error", { err }),
					);
					await advanceAfterChangeRender(jobId, job, status).catch((err) =>
						jlog.error("open change pull request error", { err }),
					);
					// The sync of a merged design file: commit it, then route each deploy (GIT-G6).
					await advanceAfterSyncDesignFile(job, status).catch((err) =>
						jlog.error("merge sync error", { err }),
					);
					// Last: the sync just above may have moved the design under an open change pull request (GIT-G9b).
					if (job.project_id) {
						await reconcileChangePullRequest(job.project_id).catch((err) =>
							jlog.error("reconcile change pull request error", { err }),
						);
					}
				} else if (job.job_type === "DEPLOY") {
					// A deploy a merge led to: its "Alethia sync" check says it deployed (#8435).
					await refreshSyncCheckAfterJob(job).catch((err) =>
						jlog.error("refresh merge sync check error", { err }),
					);
				}
			}

			// A re-scan on push (GIT-G12): its end infers the stack, opens a re-scan pull request when it
			// gained a need, and catches up with the branch head. Any other scan is ignored. Never throws.
			if (job && job.job_type === "ANALYZE_REPO" && (status === "SUCCESS" || status === "FAILED" || status === "CANCELLED")) {
				await advanceAfterRescan({ ...job, id: jobId }, status);
			}

			// Each apply of a git-managed project is one GitHub Deployment on its synced commit, moved to
			// in_progress, success, failure or error by this callback (GIT-G12). Never throws.
			if (job && job.job_type === "DEPLOY") {
				await recordGitHubDeployment({ ...job, id: jobId }, status);
			}

			// M1: provisioning status lives on the targeted environment (the job carries
			// environment_id). Legacy / non-project jobs without one simply skip the update.
			if (job?.project_id && job.environment_id && !pullRequestPlan) {
				const environmentId = job.environment_id;
				const projectId = job.project_id;
				const envMeta = {
					orgId: job.org_id,
					projectId,
				};
				// Route EVERY env-status write through the CAS RPC (lib/db/env-status.ts) so a
				// late/racing runner callback can't clobber a newer terminal state (last-writer-wins).
				// A rejected transition (a lost race) is logged + alerted inside transitionEnv and
				// never throws — a status callback must never fail on a lost race. A dropped-but-legal
				// update surfaces via that alert; converging it is the B2c reconciler backstop.
				const move = (context: EnvTransitionContext) =>
					transitionEnv(db, environmentId, context, jobId, envMeta);
				// A BYO IaC module carries its OWN lifecycle on project_iac_sources.status (the canvas's
				// external cards read their state from it). The terminal states are written by
				// finalizeDeployment; these are the in-flight and failed ones, so the module's cards can
				// show "applying" and "failed" rather than silently sitting at their last terminal state.
				// No-op on a template env (no row matches). Best-effort — never fail a status callback.
				// (Its FAILED status is written by recordJobFailed above.)
				const moveIac = (s: "CREATING" | "DESTROYING") =>
					setIacSourceStatus(projectId, environmentId, s, null).catch((err) =>
						jlog.error("set iac source status", { err }),
					);

				if (job.job_type === "DEPLOY") {
					if (status === "PROCESSING") {
						await move("deployStart");
						await moveIac("CREATING");
					} else if (status === "SUCCESS") {
						try {
							// finalizeDeployment moves the env to ACTIVE through the same CAS.
							await finalizeDeployment(jobId);
						} catch (err) {
							jlog.error("finalize deployment error", { err });
							await move("deployFailed");
						}
						// Mark a promotion SUCCEEDED if this deploy was one (no-op otherwise).
						await finalizePromotionOnDeploy(jobId).catch((err) =>
							jlog.error("finalize promotion error", { err }),
						);
						// Infra is up (env ACTIVE) — auto-enqueue a BUILD for any unbuilt repo-sourced
						// service, closing the repo→running loop. buildProject otherwise has no
						// automatic trigger; no-op when everything is built or nothing is repo-sourced.
						await enqueueBuildAfterProvision(jobId).catch((err) =>
							jlog.error("enqueue build after provision error", { err }),
						);
					}
				} else if (job.job_type === "DESTROY") {
					if (status === "PROCESSING") {
						await move("destroyStart");
						await moveIac("DESTROYING");
					} else if (status === "SUCCESS") {
						// A successful DESTROY tore down the env's infra — finalizeDeployment records it:
						// the BYO-IaC deployed-commit pin is cleared so the source can be detached again,
						// and the env's deploy stamp and cluster row say nothing runs any more (#6122).
						// Best-effort: never fail the status update.
						await finalizeDeployment(jobId).catch((err) =>
							jlog.error("finalize destroy error", { err }),
						);
						await move("destroySuccess");
					}
				} else if (job.job_type === "PLAN") {
					if (status === "SUCCESS") {
						// A plan applies nothing: an environment whose infrastructure runs goes back to ACTIVE
						// (#9424), one whose failed first deploy may have left resources goes back to FAILED
						// (#9449), and only one where nothing was applied (or all was torn down) rests at DRAFT.
						await move(planSuccessContext(await readEnvFootprint(db, environmentId)));

						// Persist what this plan says the environment COSTS. The runner has already run
						// Infracost (packages/core/infracost) and posted the breakdown; until now nobody
						// wrote it down, which is why `estimated_monthly_cost` was a column nothing wrote
						// and the cost promotion gate could never evaluate. Recorded BEFORE the promotion
						// advances, so the gate below can actually see a delta.
						// Best-effort: a plan that priced nothing (no Infracost key on the runner) is still
						// a perfectly good plan — cost is an overlay, never a reason to fail the job.
						//
						// Read from the STORED metadata (`job`, selected after the merge above), not this
						// request's body: the runner posts its plan metadata with PROCESSING and its SUCCESS
						// with none, so the body never carried `cost_breakdown` and no plan's cost was ever
						// recorded here (prod, 2026-12-22).
						const storedBreakdown = job.execution_metadata?.cost_breakdown;
						if (job.project_id && job.environment_id && storedBreakdown) {
							await recordEnvironmentCost({
								projectId: job.project_id,
								environmentId: job.environment_id,
								planJobId: jobId,
								costBreakdown: storedBreakdown,
							}).catch((err) =>
								jlog.error("record environment cost error", { err }),
							);
						}

						// If this PLAN backs a promotion, evaluate its gates now (deploy / await / block).
						await advancePromotionOnPlan(jobId).catch((err) =>
							jlog.error("advance promotion error", { err }),
						);
					}
				}
			}

			// DETECT_DRIFT: persist the runner's drift posture (posted in execution_metadata
			// by the refresh-only plan → drift.Analyze) into the per-environment day-2 record.
			if (
				job?.job_type === "DETECT_DRIFT" &&
				status === "SUCCESS" &&
				job.project_id
			) {
				const posture = job.execution_metadata?.drift_posture;
				if (posture) {
					const details = (posture.details ?? []).map((d) => ({
						address: d.address,
						type: d.type,
						kind: d.kind,
					}));
					const scannedAt = posture.scanned_at ?? new Date().toISOString();
					// The observation BEFORE this scan lands, so a scan that newly finds the cluster
					// deleted is told apart from one that finds it still gone (lib/clusters/missing.ts).
					const missingBefore = await observationBeforeReading(job.org_id, job.environment_id);
					try {
						await recordDriftPosture({
							projectId: job.project_id,
							environmentId: job.environment_id ?? null,
							inSync: posture.in_sync,
							drifted: posture.drifted,
							details,
							scannedAt,
						});
						// Says so, once per finding, when this scan turned the cluster missing — and changes
						// nothing: what to do about it is the user's (#6736).
						if (job.org_id && job.environment_id) {
							await notifyIfClusterNewlyMissing({
								orgId: job.org_id,
								environmentId: job.environment_id,
								before: missingBefore,
								jobId,
								jobType: job.job_type,
							}).catch((err) => jlog.error("missing-cluster notify (drift) error", { err }));
						}
					} catch (err) {
						jlog.error("persist drift posture error", { err });
					}
					// #841 split drift: INFRA drift is per-Fabric. When the snapshot carries a Fabric
					// (every env post-#837), also record the posture keyed on the Fabric — the single
					// per-Fabric infra truth (for `dedicated` it mirrors the env row; for a shared
					// placement it's the one state co-Fabric envs share). Best-effort.
					const fabricId = job.config_snapshot.fabric_id;
					if (typeof fabricId === "string") {
						await recordFabricDriftPosture({
							projectId: job.project_id,
							fabricId,
							inSync: posture.in_sync,
							drifted: posture.drifted,
							details,
							scannedAt,
						}).catch((err) =>
							jlog.error("persist fabric drift posture error", { err }),
						);
					}
				}
				// Day-2 reconcile self-heal (#841): fire on EITHER infra drift (tofu refresh-only
				// !in_sync) OR delivery drift (the apps ArgoCD Application is OutOfSync). The healer is
				// shared — a re-deploy restores tofu state AND re-syncs ArgoCD — so heal at most once.
				// Opt-in per env; prod stays approval-gated; backoff + circuit breaker inside maybeAutoHeal.
				const infraDrifted = !!posture && !posture.in_sync;
				const gitops = gitopsStatusReportSchema.safeParse(
					job.execution_metadata?.gitops_status,
				);
				const deliveryDrifted =
					gitops.success && gitops.data.app_health?.sync === "OutOfSync";
				if ((infraDrifted || deliveryDrifted) && job.environment_id) {
					await maybeAutoHeal(job.project_id, job.environment_id).catch((err) =>
						jlog.error("auto-heal error", { err }),
					);
				}
				// "Drift detected": each drifted condition raises, a clean one resolves (lib/alerts/drift-alerts.ts).
				if (job.org_id && job.environment_id) {
					applyDriftScan({
						orgId: job.org_id,
						projectId: job.project_id,
						environmentId: job.environment_id,
						jobId,
						infra: posture ? { inSync: posture.in_sync, drifted: posture.drifted } : undefined,
						deliverySync: gitops.success ? gitops.data.app_health?.sync : undefined,
					});
				}
				// Continuous day-2 refresh (Phase 4): the drift job also inspected the live
				// cluster (ArgoCD add-on health + Trivy security), posted alongside the posture.
				// Persist them so the Add-ons page + Evidence Security tab stay current between
				// deploys. Best-effort — never fail the status update.
				if (job.environment_id) {
					const addonStatus = job.execution_metadata?.addon_status;
					if (addonStatus) {
						await recordAddonHealth(
							job.project_id,
							job.environment_id,
							addonStatus,
						).catch((err) =>
							jlog.error("persist add-on health (drift) error", { err }),
						);
					}
					const security = job.execution_metadata?.security_report;
					if (security) {
						await recordSecurityPosture(
							job.project_id,
							job.environment_id,
							security,
						).catch((err) =>
							jlog.error("persist security posture (drift) error", { err }),
						);
					}
				}
			}

			// PROBE_CLUSTER: persist the runner's cluster-alive result (posted on
			// execution_metadata.probe_result by RunProbe) as an append-only environment_probes
			// history row, and — when the cluster just went dark (a true→false liveness transition)
			// — raise a distinct critical outage alert exactly once. An unreachable cluster is a
			// SUCCESSFUL probe with reachable=false (never a job failure), so this rides SUCCESS.
			// Best-effort: a probe-ingest failure must never fail the runner's status update.
			if (
				job?.job_type === "PROBE_CLUSTER" &&
				status === "SUCCESS" &&
				job.project_id &&
				job.environment_id
			) {
				const probe = job.execution_metadata?.probe_result;
				if (probe) {
					const missingBefore = await observationBeforeReading(job.org_id, job.environment_id);
					try {
						// probed_at is the server clock at ingest — the honest "when the console learned
						// it" axis (the runner's ProbeResult carries no timestamp).
						const { becameUnreachable, becameReachable } = await recordProbeResult({
							projectId: job.project_id,
							environmentId: job.environment_id,
							reachable: probe.reachable,
							message: probe.message ?? null,
							detail: probe.detail ?? {},
							probedAt: new Date().toISOString(),
						});
						// Page only for an ACTIVE env (#6736): a non-ACTIVE env is probed too now — one
						// stranded in flight, FAILED, or a plan over a live cluster — and its cluster going
						// dark is shown on its cards (Unreachable / Missing), not raised as an outage.
						const [probedEnv] = becameUnreachable
							? await db
									.select({ status: projectEnvironments.status })
									.from(projectEnvironments)
									.where(eq(projectEnvironments.id, job.environment_id))
									.limit(1)
							: [];
						if (becameUnreachable && job.org_id && probedEnv?.status === "ACTIVE") {
							emitAlertEventSafe(job.org_id, "system.project.cluster_unreachable", {
								title: "Cluster unreachable",
								summary:
									probe.message ||
									"A cluster-alive probe could not reach the environment's API server (it was reachable on the previous probe).",
								severity: "critical",
								job_id: jobId,
								job_type: job.job_type,
								project_id: job.project_id,
								environment_id: job.environment_id,
								subject_key: `env:${job.environment_id}`,
							});
						}
						// The cluster answers again: its "Cluster unreachable" alert resolves.
						if (becameReachable && job.org_id) {
							resolveAlertSafe(job.org_id, "system.project.cluster_unreachable", `env:${job.environment_id}`);
						}
						// A probe the cloud answered "not found" can turn the cluster missing (#6736).
						if (job.org_id) {
							await notifyIfClusterNewlyMissing({
								orgId: job.org_id,
								environmentId: job.environment_id,
								before: missingBefore,
								jobId,
								jobType: job.job_type,
							}).catch((err) => jlog.error("missing-cluster notify (probe) error", { err }));
						}
					} catch (err) {
						jlog.error("persist probe result error", { err });
					}
				}
			}

			// CHART_SCAN: write the chart-safety verify.Report back onto the chart row (done/failed).
			// (A FAILED scan is finalized by recordJobFailed above.)
			if (job?.job_type === "CHART_SCAN" && status === "SUCCESS") {
				await finalizeChartScan(jobId).catch((err) =>
					jlog.error("finalize chart scan error", { err }),
				);
			}

			// IAC_SCAN: write the BYO-IaC scan report back onto its project_iac_sources row and
			// pin the scanned commit (done/failed).
			if (job?.job_type === "IAC_SCAN" && status === "SUCCESS") {
				await finalizeIacScan(jobId).catch((err) =>
					jlog.error("finalize IaC scan error", { err }),
				);
			}

			// BUILD (W2 image build & push): persist each service's built image digest
			// (execution_metadata.build_result) into project_services.resolved_image, then chain
			// the app-workload DEPLOY that renders those services with the real images (retiring
			// ":latest"). Both are best-effort — a finalize/enqueue hiccup must not fail the
			// runner's status update.
			if (job?.job_type === "BUILD" && status === "SUCCESS") {
				await finalizeBuild(jobId).catch((err) =>
					jlog.error("finalize build error", { err }),
				);
				await enqueueDeployAfterBuild(jobId).catch((err) =>
					jlog.error("enqueue deploy after build error", { err }),
				);
			}

		}

		// Bill managed-runner job-minutes once the job is terminal (best-effort; a
		// metering failure must never fail the runner's status update).
		if (status === "SUCCESS" || status === "FAILED") {
			try {
				await reportJobUsageOnce(jobId);
			} catch (err) {
				jlog.error("usage metering failed", { err });
			}
		}

		return NextResponse.json({ success: true });
	} catch (err: unknown) {
		// The job is no longer this runner's (stale-job recovery requeued it). 409, not 500: the
		// runner treats this as a lost claim and stops the job, where a 500 reads as a transient
		// failure to retry through — or, before #5162, to discard.
		if (pgErrorCode(err) === JOB_NOT_OWNED_SQLSTATE) {
			jlog.warn("status post refused: job not owned by this runner");
			return NextResponse.json(
				{ error: "Job not found or not owned by this runner" },
				{ status: 409 },
			);
		}
		const message =
			err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}
