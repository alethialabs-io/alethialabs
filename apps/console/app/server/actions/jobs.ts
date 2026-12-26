"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The jobs domain's server actions. Its reads (the list page, one job, its status, its plan result,
// its log head, one project's jobs) are GET procedures in lib/rpc/procedures/jobs.ts (#6121);
// what stays here is the unfiltered list the shell reads, and the writes.

import { z } from "zod";
import type { JobRerunAuditChanges } from "@/types/jsonb.types";
import { tryPlanProject, tryProvisionProject } from "@/app/server/actions/projects";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { authorize } from "@/lib/authz/guard";
import { signedJob } from "@/lib/db/signed-job";
import { projectOrgRefusal } from "@/lib/projects/project-org";
import { withScope } from "@/lib/db";
import { ENV_TRANSITIONS, EnvStateConflictError } from "@/lib/db/env-status";
import {
	auditLog,
	cloudIdentities,
	jobs,
	projectEnvironments,
	projects,
	runners,
} from "@/lib/db/schema";
import { assertJobQuotaAllowed } from "@/lib/billing/job-quota";
import { assertUsageAllowed, UsageLimitError } from "@/lib/billing/usage-guard";
import { cancelJobAs } from "@/lib/jobs/cancel";
import { rerunRouteOf } from "@/lib/jobs/operation";
import { JOB_RERUN_COMPONENT } from "@/lib/jobs/related";
import { redactJobRow } from "@/lib/jobs/redact-snapshot";
import { resolveExceptionEnd } from "@/lib/evidence/exception-policy";
import { readExceptionCapHours } from "@/lib/evidence/pending-exception";
import { jobVisibleTo } from "@/lib/jobs/visibility";
import { snapshotWithoutRunnerToken } from "@/lib/runners/lifecycle-token";
import { log } from "@/lib/observability/log";
import { newTraceparent } from "@/lib/observability/trace";
import { readJob } from "@/lib/rpc/procedures/jobs";
import { notifyScaler } from "@/lib/scaler";
import { and, desc, eq } from "drizzle-orm";

/** Fetches every job visible to the reader, with project, runner, provider and environment joined. */
export async function getJobs() {
	const actor = await authorize("view", { type: "job" });
	const owner = actor.userId;
	// Job visibility follows project visibility (lib/jobs/visibility.ts), as in every jobs read.
	const visible = await jobVisibleTo(actor);
	return withScope({ ownerId: owner, orgId: actor.orgId }, async (tx) => {
		const rows = await tx
			.select({
				job: jobs,
				project_name: projects.project_name,
				project_slug: projects.slug,
				runner_name: runners.name,
				runner_version: runners.version,
				cloud_provider: cloudIdentities.provider,
				cloud_identity_status: cloudIdentities.status,
				environment_name: projectEnvironments.name,
				environment_stage: projectEnvironments.stage,
			})
			.from(jobs)
			.leftJoin(projects, eq(jobs.project_id, projects.id))
			.leftJoin(runners, eq(jobs.runner_id, runners.id))
			.leftJoin(cloudIdentities, eq(jobs.cloud_identity_id, cloudIdentities.id))
			.leftJoin(
				projectEnvironments,
				eq(jobs.environment_id, projectEnvironments.id),
			)
			.where(visible)
			.orderBy(desc(jobs.created_at));

		return rows.map((r) => ({
			// Keeps the job-snapshot filter (lib/jobs/redact-snapshot.ts) on every user-facing row.
			...redactJobRow(r.job),
			project_name: r.project_name ?? null,
			project_slug: r.project_slug ?? null,
			runner_name: r.runner_name ?? null,
			runner_version: r.runner_version ?? null,
			cloud_provider: r.cloud_provider ?? null,
			cloud_identity_status: r.cloud_identity_status ?? null,
			environment_name: r.environment_name ?? null,
			environment_stage: r.environment_stage ?? null,
		}));
	});
}

/** A job row enriched with joined project/runner/provider display fields (from getJobs). */
export type JobWithMeta = Awaited<ReturnType<typeof getJobs>>[number];

/**
 * The usage cap and the daily job quota, refused as the plan gate they are: their message names the
 * way out (wait, or upgrade) and is shown as written.
 */
async function refuseOverUsage(orgId: string): Promise<void> {
	try {
		await assertUsageAllowed(orgId);
		await assertJobQuotaAllowed(orgId);
	} catch (error) {
		if (error instanceof UsageLimitError) throw new ActionRefusal("entitlement", error.message, "usage");
		throw error;
	}
}

/**
 * True when the environment is not in a state a deploy may be queued from, which means another
 * job on it is queued or running (the `enqueueDeploy` from-states, lib/db/env-status.ts). Read as
 * the actor, through RLS.
 */
async function environmentHasJobInFlight(actor: { userId: string; orgId: string }, environmentId: string): Promise<boolean> {
	const deployableFrom: readonly string[] = ENV_TRANSITIONS.enqueueDeploy.from;
	const [env] = await withScope({ ownerId: actor.userId, orgId: actor.orgId }, (tx) =>
		tx
			.select({ status: projectEnvironments.status })
			.from(projectEnvironments)
			.where(eq(projectEnvironments.id, environmentId))
			.limit(1),
	);
	return env !== undefined && !deployableFrom.includes(env.status);
}

/** Why a deploy is not re-run as it was: a deploy applies a current reviewed plan. */
const RERUN_DEPLOY =
	"A deploy applies a reviewed plan, so it runs again from a new one: plan this environment, review the plan, then apply it.";

/**
 * Runs a job again (see lib/jobs/operation.ts for the rule).
 *
 * - A project's plan runs again through the entry point a fresh run uses (`tryPlanProject`)
 *   against the same project and environment: the project permission for that operation, the
 *   one-job-in-flight guard on the environment, the queue-time gates and the project's current
 *   configuration all come from there.
 * - A project's deploy queues nothing (decision M23: a deploy applies a current reviewed plan, and
 *   the original deploy's plan is no longer current). It is answered in a fixed order: the project
 *   permission to deploy (a `forbidden`), then a job in flight on the environment (the enqueue's
 *   own conflict sentence), then a sentence that says to plan again.
 * - A project's destroy is refused: a destroy starts from the environment. The route type has no
 *   destroy member, so this function has no branch that could reach `tryDestroyProject`.
 * - An allow-listed org-level job is re-queued as a copy of itself under the org's job permission.
 * - Any other job is refused with a sentence that says where to run it again.
 *
 * Only a job of the actor's active org can be re-run, and a job the reader cannot see (job visibility
 * follows project visibility) is not found.
 */
async function rerun(jobId: string): Promise<{ id: string }> {
	const actor = await authorize("view", { type: "job", id: jobId });
	const visible = await jobVisibleTo(actor);
	const [original] = await withScope({ ownerId: actor.userId, orgId: actor.orgId }, (tx) =>
		tx
			.select({
				job_type: jobs.job_type,
				config_snapshot: jobs.config_snapshot,
				cloud_identity_id: jobs.cloud_identity_id,
				project_id: jobs.project_id,
				environment_id: jobs.environment_id,
				org_id: jobs.org_id,
				project_org_id: projects.org_id,
			})
			.from(jobs)
			.leftJoin(projects, eq(jobs.project_id, projects.id))
			.where(and(eq(jobs.id, jobId), visible))
			.limit(1),
	);

	if (!original) throw new ActionRefusal("not-found", "Job not found.");
	if (original.org_id !== actor.orgId) {
		throw new ActionRefusal(
			"conflict",
			original.org_id === actor.userId
				? "This job belongs to your personal workspace — switch to it to run this."
				: "This job belongs to another organization — switch to it to run this.",
		);
	}

	const route = rerunRouteOf(original);
	if (route.kind === "refuse") throw new ActionRefusal("conflict", route.reason);
	if (route.kind === "project") {
		if (original.project_org_id === null) throw new ActionRefusal("not-found", "Project not found.");
		const refusal = projectOrgRefusal(original.project_org_id, actor);
		if (refusal) throw new ActionRefusal("conflict", refusal);
		// A deploy applies a current reviewed plan (decision M23), and the plan the original deploy
		// applied is not current once that deploy was queued after it. So a deploy runs again by
		// planning again, and nothing is queued here. The answers come in a fixed order: a caller
		// without deploy on the project is told that and nothing about the environment; then a job
		// in flight on the environment wins, as it does for every enqueue; then "plan again".
		if (route.operation !== "plan") {
			await authorize("deploy", { type: "project", id: route.projectId });
			if (route.environmentId && (await environmentHasJobInFlight(actor, route.environmentId))) {
				throw new ActionRefusal("conflict", new EnvStateConflictError("enqueueDeploy").message);
			}
			throw new ActionRefusal("conflict", RERUN_DEPLOY);
		}
		const result = await tryPlanProject(route.projectId, null, route.environmentId);
		if (!result.ok) throw new ActionRefusal("conflict", result.error);
		// The lineage row (Jobs S11): the new plan is a re-run of this job.
		await recordRerun(actor, route.projectId, result.jobId, jobId);
		return { id: result.jobId };
	}

	// A job with no project: a copy of itself, under the org's permission to create jobs.
	await authorize("create", { type: "job" });
	await refuseOverUsage(actor.orgId);
	const [copy] = await withScope({ ownerId: actor.userId, orgId: actor.orgId }, (tx) =>
		tx
			.insert(jobs)
			.values(signedJob({
				user_id: actor.userId,
				org_id: actor.orgId,
				job_type: original.job_type,
				initiated_by: "user",
				config_snapshot: snapshotWithoutRunnerToken(original.config_snapshot),
				cloud_identity_id: original.cloud_identity_id,
				status: "QUEUED",
				// A rerun is a fresh operation → a new trace root (not the original's).
				traceparent: newTraceparent(),
			}))
			.returning({ id: jobs.id }),
	);
	notifyScaler();
	return copy;
}

/**
 * Records that `newJobId` re-runs `originalId`, on `projectId`'s audit trail (Jobs S11). Best effort
 * AFTER the job is queued: a lineage row that cannot be written loses the "re-planned as" link, never
 * the re-run itself.
 */
async function recordRerun(
	actor: { userId: string; orgId: string },
	projectId: string,
	newJobId: string,
	originalId: string,
): Promise<void> {
	const changes: JobRerunAuditChanges = { event: "job.rerun", rerun_of: originalId };
	try {
		await withScope({ ownerId: actor.userId, orgId: actor.orgId }, (tx) =>
			tx.insert(auditLog).values({
				project_id: projectId,
				user_id: actor.userId,
				// PROVISIONED, as every queued job's row is: CREATED and UPDATED are design writes, and
				// would move the environment's design revision (lib/projects/design-revision.ts).
				action: "PROVISIONED",
				component_type: JOB_RERUN_COMPONENT,
				component_id: newJobId,
				changes,
			}),
		);
	} catch (error) {
		log.warn("jobs: could not record the re-run's lineage", { newJobId, originalId, err: error });
	}
}

/** A job addressed by id, as the client sends it. */
const jobInput = z.object({ jobId: z.uuid() });

/**
 * {@link rerun} through the mutation contract: refusals come back as values, never as digests.
 * A `"use server"` file exports only async functions, so the contract is applied inside one.
 */
export async function rerunJob(raw: z.input<typeof jobInput>): Promise<ActionResult<{ id: string }>> {
	return defineAction({ input: jobInput, run: ({ input }) => rerun(input.jobId) })(raw);
}

/**
 * Cancels a queued, claimed or processing job, through the one cancel both the console and the CLI
 * use (lib/jobs/cancel.ts): the job read as this actor (RLS, the addressed org and job visibility),
 * the permission its operation takes on its target, a conditional flip, and the runner signalled
 * when the job it flipped had been claimed — the runner SIGINTs the in-flight `tofu apply` so it finishes the current
 * resource, writes state and releases the state lock, then re-posts CANCELLED.
 */
async function cancel(jobId: string): Promise<null> {
	const actor = await authorize("edit", { type: "job", id: jobId });
	// The job is bound to the addressed org explicitly: RLS also admits the caller's own personal
	// org, and a decision taken under this org's grants must only ever write this org's rows.
	// The CLI's cancel (app/api/cli/jobs/[id]/cancel/route.ts) differs on purpose: a session there is
	// scoped to `auth.orgScope`, which also holds the caller's personal org (#4154).
	const where = and(eq(jobs.org_id, actor.orgId), await jobVisibleTo(actor));
	if (!where) throw new Error("no tenancy predicate");
	const outcome = await cancelJobAs(actor, jobId, where, (work) =>
		withScope({ ownerId: actor.userId, orgId: actor.orgId }, work),
	);
	switch (outcome.kind) {
		case "cancelled":
			return null;
		case "not-found":
			throw new ActionRefusal("not-found", "Job not found.");
		case "no-target":
			throw new ActionRefusal("not-found", "This job's runner or project no longer exists, so it can't be cancelled here.");
		case "not-cancellable":
			// The usual way here is a race: the job finished between the dialog opening and the click
			// (Jobs design §4). Say that plainly; anything else keeps the status-named refusal.
			throw new ActionRefusal(
				"conflict",
				["SUCCESS", "FAILED", "CANCELLED"].includes(outcome.status)
					? "It had already finished, so nothing was cancelled."
					: `This job is ${outcome.status.toLowerCase()} — only a queued or running job can be cancelled.`,
			);
	}
}

/** {@link cancel} through the mutation contract. */
export async function cancelJob(raw: z.input<typeof jobInput>): Promise<ActionResult<null>> {
	return defineAction({ input: jobInput, run: ({ input }) => cancel(input.jobId) })(raw);
}

/** A plan job to apply, and the runner the user picked (null: any runner). */
const applyInput = z.object({
	planJobId: z.uuid(),
	runnerId: z.string().min(1).max(200).nullable(),
});

/**
 * Applies a successful PLAN: queues the deploy of exactly that plan, against the project AND THE
 * ENVIRONMENT the plan ran for — both read from the plan job on the server, never taken from the
 * client. Without the environment the deploy went to the project's default environment, whatever
 * environment the reviewed plan was of. A refusal the user can act on (no cloud account, a job
 * already in flight, the usage cap) comes back as its own sentence.
 */
export async function applyPlan(raw: z.input<typeof applyInput>): Promise<ActionResult<{ jobId: string }>> {
	return defineAction({ input: applyInput, run: ({ input }) => apply(input.planJobId, input.runnerId) })(raw);
}

/** The body of {@link applyPlan}: the plan job is read (visibility-aware), then deployed as reviewed. */
async function apply(planJobId: string, runnerId: string | null): Promise<{ jobId: string }> {
	const plan = await readJob(planJobId);
	if (!plan) throw new ActionRefusal("not-found", "Job not found.");
	if (plan.job_type !== "PLAN" || plan.status !== "SUCCESS" || !plan.project_id) {
		throw new ActionRefusal("conflict", "Only a successful plan of a project can be applied.");
	}
	const result = await tryProvisionProject(plan.project_id, plan.id, runnerId, plan.environment_id);
	if (!result.ok) throw new ActionRefusal("conflict", result.error);
	return { jobId: result.jobId };
}

/**
 * Record an authorized, time-boxed verification override on a QUEUED deploy job
 * (elench). The runner reads `jobs.verify_override` and passes it to the
 * fail-closed gate so a deliberate, accountable waiver can let an apply proceed
 * despite a failing control — disabling the gate wholesale is never an option.
 * `by` is stamped server-side to the authorizing actor; the waiver expires after
 * `ttlHours` (default 24), bounded by the exception policy (lib/evidence/exception-policy.ts). Requires edit authority on the job, and only a job of the addressed
 * org that the actor can see is written.
 */
export async function recordVerifyOverride(
	jobId: string,
	controls: string[],
	reason: string,
	ttlHours = 24,
) {
	if (controls.length === 0) {
		throw new Error("At least one control id is required to record an override");
	}
	if (!reason.trim()) {
		throw new Error("A reason is required for a verification override");
	}
	const actor = await authorize("edit", { type: "job", id: jobId });
	const owner = actor.userId;
	// The same length policy as the console's exceptions: at least an hour, at most the org's maximum.
	const capHours = await withScope({ ownerId: owner, orgId: actor.orgId }, (tx) => readExceptionCapHours(tx, actor.orgId));
	const end = resolveExceptionEnd({ hours: ttlHours }, { now: new Date(), capHours });
	if (!end.ok) throw new Error(`A verification override's length is out of bounds (${end.reason})`);
	const expiry = end.endsAt.toISOString();
	// Bound to the addressed org explicitly (RLS also admits the caller's own personal org) and to
	// job visibility, as cancel and re-run are: a job outside either is "not found".
	const target = and(eq(jobs.id, jobId), eq(jobs.org_id, actor.orgId), await jobVisibleTo(actor));
	if (!target) throw new Error("no tenancy predicate");
	return withScope({ ownerId: owner, orgId: actor.orgId }, async (tx) => {
		const [job] = await tx
			.select({ status: jobs.status })
			.from(jobs)
			.where(target)
			.limit(1);
		if (!job) throw new ActionRefusal("not-found", "Job not found.");
		if (job.status !== "QUEUED") {
			throw new Error(
				`A verification override can only be set on a QUEUED job (status ${job.status})`,
			);
		}
		const [written] = await tx
			.update(jobs)
			.set({
				verify_override: {
					controls,
					reason: reason.trim(),
					by: actor.userId,
					expiry,
				},
			})
			.where(and(target, eq(jobs.status, "QUEUED")))
			.returning({ id: jobs.id });
		// The write is conditional on QUEUED: a job a runner claimed between the read and the write
		// is not written, and the caller is told so rather than handed a silent success.
		if (!written) {
			throw new ActionRefusal(
				"conflict",
				"This job is no longer queued, so a verification override can't be set on it.",
			);
		}
	});
}
