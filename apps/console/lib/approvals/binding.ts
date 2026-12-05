// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What an approval is bound to, and whether that binding still describes the environment.
//
// An approval names a plan job and that plan's digest. It stays good only while the plan is still the
// thing that would run: the named PLAN job succeeded with exactly the approved digest, it is the kind
// of plan the operation runs, no build, deploy or destroy of the environment was queued after it, and
// no newer plan of the same kind succeeded.
//
// - DEPLOY — bound to an apply plan (`destroy_plan` false).
// - DESTROY — bound to a destroy-mode plan (`destroy_plan` true, #7455): the teardown itself, planned
//   with `tofu plan -destroy`, which the destroy then applies and nothing else. Until #7455 a destroy
//   was bound to the plan the environment's latest successful DEPLOY applied; that binding is gone,
//   so an approval recorded under it no longer names a destroy plan and reads as `plan_changed`.
//
// Read by the queue gate (gate.ts) when an approval is consumed, by request.ts when one is created and
// by decide.ts / read.ts when one is shown or decided, so all four agree on "still current".
//
// A PROJECT DELETE (#8877) names no environment and no job: it is bound to the digest of the project's
// identity and blocker list (lib/deletion/project-delete.ts), and is current while the project, as it
// stands now, still hashes to it. An environment-bound row missing its environment or its job (which
// `apply_approvals_target_shape` refuses in the database) is never current.

import { and, desc, eq, inArray, ne } from "drizzle-orm";
import type { Db, Tx } from "@/lib/db";
import { jobs } from "@/lib/db/schema";
import { currentProjectDelete } from "@/lib/deletion/project-delete";
import { createdAfterPlan, planDigestOf } from "./plan-binding";
import type { ApprovalOperation } from "./types";

/** A database handle or a transaction: every read here works on either. */
export type Executor = Db | Tx;

/** The job types whose queueing moves the environment past a plan or an applied state. */
const RUN_JOB_TYPES = ["BUILD", "DEPLOY", "DESTROY"] as const;

/**
 * The fields of an approval its binding is checked from. `environment_id` and `plan_job_id` are null
 * only for a `delete_project`, which is checked from `project_id` instead.
 */
export interface ApprovalBinding {
	project_id?: string | null;
	environment_id: string | null;
	operation: ApprovalOperation;
	plan_job_id: string | null;
	plan_sha256: string;
}

/** An environment-bound approval's target, narrowed: its environment and the job it names. */
export interface EnvironmentBinding {
	environmentId: string;
	planJobId: string;
}

/**
 * The environment and job `approval` is bound to, or null for a `delete_project` (which names
 * neither) and for a row missing either. Every reader that needs an environment narrows through this.
 */
export function environmentBindingOf(
	approval: Pick<ApprovalBinding, "operation" | "environment_id" | "plan_job_id">,
): EnvironmentBinding | null {
	if (approval.operation === "delete_project") return null;
	if (!approval.environment_id || !approval.plan_job_id) return null;
	return { environmentId: approval.environment_id, planJobId: approval.plan_job_id };
}

/** Why a binding no longer holds. Every value makes the approval `superseded`. */
export type BindingStaleReason =
	/** The plan job is gone, has not succeeded, is not the kind of plan the operation runs, or its digest is not the approved one. */
	| "plan_changed"
	/** A build, deploy or destroy of the environment was queued after the plan. */
	| "run_since_plan"
	/** A newer plan of the same kind succeeded for the environment. */
	| "newer_plan";

/** The sentence each {@link BindingStaleReason} is shown as, for the operation the approval is for. */
export function staleMessage(reason: BindingStaleReason, operation: ApprovalOperation = "deploy"): string {
	if (operation === "delete_project") {
		// A project delete binds the project's identity and blocker list (#8877).
		return "The project changed since this delete was requested: it was renamed, removed, or something now blocks deleting it. Request the delete again.";
	}
	if (operation === "release") {
		// A release binds the environment's last state-writing job, not a plan (#6927).
		return reason === "plan_changed"
			? "The environment's state is no longer the one this release was requested for. Request the release again."
			: "Something was built, deployed or destroyed on this environment after the release was requested. Request the release again.";
	}
	const plan = operation === "destroy" ? "destroy plan" : "plan";
	switch (reason) {
		case "plan_changed":
			return `The approved ${plan} is no longer the ${plan} on record for this environment. Run a new ${plan} and request a new approval.`;
		case "run_since_plan":
			return `Something was built, deployed or destroyed on this environment after the approved ${plan}. Run a new ${plan} and request a new approval.`;
		case "newer_plan":
			return `A newer ${plan} of this environment succeeded after the approved one. Request an approval for the newer ${plan}.`;
	}
}

/** The latest successful DEPLOY of an environment and the reviewed plan it applied, or null. */
export async function appliedState(
	db: Executor,
	environmentId: string,
): Promise<{ deployJobId: string; planJobId: string | null; planSha256: string | null; createdAt: Date } | null> {
	const [row] = await db
		.select({
			id: jobs.id,
			plan_job_id: jobs.plan_job_id,
			plan_sha256: jobs.plan_sha256,
			created_at: jobs.created_at,
		})
		.from(jobs)
		.where(and(eq(jobs.environment_id, environmentId), eq(jobs.job_type, "DEPLOY"), eq(jobs.status, "SUCCESS")))
		.orderBy(desc(jobs.created_at))
		.limit(1);
	if (!row) return null;
	return { deployJobId: row.id, planJobId: row.plan_job_id, planSha256: row.plan_sha256, createdAt: row.created_at };
}

/** True when a build, deploy or destroy of the environment was queued after plan `planJobId`, `excludeJobId` aside. */
async function runQueuedSince(db: Executor, environmentId: string, planJobId: string, excludeJobId?: string): Promise<boolean> {
	const [later] = await db
		.select({ id: jobs.id })
		.from(jobs)
		.where(
			and(
				eq(jobs.environment_id, environmentId),
				inArray(jobs.job_type, [...RUN_JOB_TYPES]),
				createdAfterPlan(planJobId),
				...(excludeJobId ? [ne(jobs.id, excludeJobId)] : []),
			),
		)
		.limit(1);
	return Boolean(later);
}

/**
 * Null while `approval`'s binding still describes its environment, else why not. `excludeJobId` is the
 * job being queued against it right now, in the same transaction, which is not a run "since".
 *
 * The plan's kind is part of the binding: a deploy approval naming a destroy plan, or a destroy
 * approval naming an apply plan, is `plan_changed` — never current.
 */
export async function bindingStaleReason(
	db: Executor,
	approval: ApprovalBinding,
	excludeJobId?: string,
): Promise<BindingStaleReason | null> {
	if (approval.operation === "delete_project") return projectDeleteStaleReason(db, approval);
	const bound = environmentBindingOf(approval);
	if (!bound) return "plan_changed";
	if (approval.operation === "release") return releaseBindingStaleReason(db, bound, excludeJobId);
	const { environmentId, planJobId } = bound;
	const destroyPlan = approval.operation === "destroy";
	const [plan] = await db
		.select({
			status: jobs.status,
			plan_sha256: jobs.plan_sha256,
			execution_metadata: jobs.execution_metadata,
			destroy_plan: jobs.destroy_plan,
		})
		.from(jobs)
		.where(
			and(
				eq(jobs.id, planJobId),
				eq(jobs.job_type, "PLAN"),
				eq(jobs.environment_id, environmentId),
			),
		)
		.limit(1);
	if (
		!plan ||
		plan.status !== "SUCCESS" ||
		plan.destroy_plan !== destroyPlan ||
		planDigestOf(plan) !== approval.plan_sha256
	) {
		return "plan_changed";
	}
	if (await runQueuedSince(db, environmentId, planJobId, excludeJobId)) return "run_since_plan";
	const [newer] = await db
		.select({ id: jobs.id })
		.from(jobs)
		.where(
			and(
				eq(jobs.environment_id, environmentId),
				eq(jobs.job_type, "PLAN"),
				eq(jobs.destroy_plan, destroyPlan),
				eq(jobs.status, "SUCCESS"),
				ne(jobs.id, planJobId),
				createdAfterPlan(planJobId),
			),
		)
		.limit(1);
	return newer ? "newer_plan" : null;
}

/**
 * The environment's latest succeeded destroy plan, when it is still current (nothing built, deployed
 * or destroyed since, and no newer destroy plan), else null. What a destroy approval is requested
 * against when the caller names an environment rather than a plan (the agents' destroy tools).
 */
export async function currentDestroyPlan(db: Executor, environmentId: string): Promise<{ planJobId: string } | null> {
	const [plan] = await db
		.select({ id: jobs.id })
		.from(jobs)
		.where(
			and(
				eq(jobs.environment_id, environmentId),
				eq(jobs.job_type, "PLAN"),
				eq(jobs.destroy_plan, true),
				eq(jobs.status, "SUCCESS"),
			),
		)
		.orderBy(desc(jobs.created_at))
		.limit(1);
	if (!plan) return null;
	if (await runQueuedSince(db, environmentId, plan.id)) return null;
	return { planJobId: plan.id };
}

/** The job types that write an environment's tofu state: what a release hands over is their result. */
const STATE_WRITING_JOB_TYPES = ["DEPLOY", "DESTROY"] as const;

/**
 * The environment's last state-writing job (a DEPLOY or a DESTROY, whatever its outcome), or null when
 * none ran. A release approval (#6927) binds it as `plan_job_id`, and the handover bundle's digest as
 * `plan_sha256`: the approval then means "release THIS state", and anything run since supersedes it.
 */
export async function lastStateWritingJob(db: Executor, environmentId: string): Promise<{ id: string } | null> {
	const [row] = await db
		.select({ id: jobs.id })
		.from(jobs)
		.where(and(eq(jobs.environment_id, environmentId), inArray(jobs.job_type, [...STATE_WRITING_JOB_TYPES])))
		.orderBy(desc(jobs.created_at))
		.limit(1);
	return row ?? null;
}

/**
 * Why a release approval's binding no longer holds, or null. `plan_changed` when its bound job is not
 * this environment's state-writing job any more; `run_since_plan` when a build, deploy or destroy was
 * queued after it. The bundle digest itself is re-checked when the release runs, against the bundle
 * rebuilt from the state as it is then (lib/deletion/release.ts).
 */
async function releaseBindingStaleReason(
	db: Executor,
	approval: EnvironmentBinding,
	excludeJobId?: string,
): Promise<BindingStaleReason | null> {
	const [bound] = await db
		.select({ id: jobs.id })
		.from(jobs)
		.where(
			and(
				eq(jobs.id, approval.planJobId),
				eq(jobs.environment_id, approval.environmentId),
				inArray(jobs.job_type, [...STATE_WRITING_JOB_TYPES]),
			),
		)
		.limit(1);
	if (!bound) return "plan_changed";
	if (await runQueuedSince(db, approval.environmentId, approval.planJobId, excludeJobId)) return "run_since_plan";
	return null;
}

/**
 * Why a project-delete approval's binding no longer holds, or null: `plan_changed` when the project is
 * gone or, as it stands now (its name, its blockers), no longer hashes to the approved digest.
 */
async function projectDeleteStaleReason(db: Executor, approval: ApprovalBinding): Promise<BindingStaleReason | null> {
	if (!approval.project_id) return "plan_changed";
	const current = await currentProjectDelete(db, approval.project_id);
	if (!current || current.digest !== approval.plan_sha256) return "plan_changed";
	return null;
}
