"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The jobs the canvas can run against an environment (W6).
//
// `provision_job_type` has thirteen values. AUDIT, DETECT_DRIFT, PROBE_CLUSTER, CHART_SCAN and
// IAC_SCAN all exist, all have runner-side executors, and drift and probe even run on a SCHEDULE
// already — and the canvas offered exactly two of them: Deploy and Destroy.
//
// Nothing here is a new backend capability. `planProject` / `queueDriftDetection` / `scanByoChart` /
// `scanIacSource` already existed; these two fill the gaps so every job the platform can run is
// reachable from the board:
//   • probe-now  — the scheduled sweeper could probe; a person could not.
//   • audit-this-environment — `queueAudit` took a plan JSON you had to supply yourself. There was
//     no way to say "audit what I have".

import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal } from "@/lib/actions/result";
import { returnedRefusalAsConflict } from "@/lib/canvas/write-refusals";
import { assertJobQuotaAllowed } from "@/lib/billing/job-quota";
import { UsageLimitError } from "@/lib/billing/usage-guard";
import { signedJob } from "@/lib/db/signed-job";
import { authorize } from "@/lib/authz/guard";
import { getServiceDb } from "@/lib/db";
import {
	jobs,
	projectEnvironments,
	projects,
	type ProvisionJobStatus,
	type ProvisionJobType,
} from "@/lib/db/schema";
import type { KeysetListPage } from "@/lib/queries/keyset";
import { notifyScaler } from "@/lib/scaler";
import { withActorScope } from "@/lib/db";
import { sentence } from "@/i18n/sentences";

/** Jobs the environment is still working through. */
const IN_FLIGHT = ["QUEUED", "CLAIMED", "PROCESSING"] as const;

/**
 * What {@link queueClusterProbe} and {@link queueEnvironmentAudit} answer: the queued job, or a
 * refusal the user can act on, as a VALUE.
 *
 * WHY A VALUE (#5454). Both used to THROW "Run a plan first", "never been deployed", "already
 * running" and the free daily job quota. In a production build Next replaces a message thrown out
 * of a `"use server"` export with a digest, so the Run menu's toast showed noise where the reason
 * belonged. The same fix #5445 made for Plan and Detect drift. "Environment not found" and an
 * authorization failure still throw: neither is something the person at the menu can fix, and an
 * unexpected error's redaction is the correct behaviour.
 */
export type CanvasJobResult =
	| { ok: true; jobId: string }
	| { ok: false; error: string };

/**
 * Runs the free daily job quota check and returns its refusal as a sentence, or null when the job
 * may queue. Only {@link UsageLimitError} is a refusal; anything else rethrows.
 */
async function jobQuotaRefusal(orgId: string): Promise<string | null> {
	try {
		await assertJobQuotaAllowed(orgId);
		return null;
	} catch (err) {
		if (err instanceof UsageLimitError) return err.message;
		throw err;
	}
}

/** The environment must belong to a project in the caller's org. */
async function assertEnvInOrg(
	projectId: string,
	environmentId: string,
	orgId: string,
) {
	const db = getServiceDb();
	const [env] = await db
		.select({ id: projectEnvironments.id })
		.from(projectEnvironments)
		.innerJoin(projects, eq(projectEnvironments.project_id, projects.id))
		.where(
			and(
				eq(projectEnvironments.id, environmentId),
				eq(projectEnvironments.project_id, projectId),
				eq(projects.org_id, orgId),
			),
		)
		.limit(1);
	if (!env) throw new ActionRefusal("not-found", sentence("environmentNotFound"));
}

/**
 * The job whose `config_snapshot` a follow-up job should reuse: the environment's last successful
 * DEPLOY. A probe reads the environment's OpenTofu state outputs to find the cluster, so it has to
 * run against the same configuration the deploy used — which is exactly what the scheduled sweeper
 * does (`lib/probes/dispatch.ts`).
 */
async function lastDeploy(projectId: string, environmentId: string) {
	const db = getServiceDb();
	const [row] = await db
		.select({
			user_id: jobs.user_id,
			project_id: jobs.project_id,
			cloud_identity_id: jobs.cloud_identity_id,
			config_snapshot: jobs.config_snapshot,
		})
		.from(jobs)
		.where(
			and(
				eq(jobs.project_id, projectId),
				eq(jobs.environment_id, environmentId),
				eq(jobs.job_type, "DEPLOY"),
				eq(jobs.status, "SUCCESS"),
			),
		)
		.orderBy(desc(jobs.created_at))
		.limit(1);
	return row ?? null;
}

/** True when the environment already has a job of this type in flight. */
async function hasInFlight(
	projectId: string,
	environmentId: string,
	jobType: "PROBE_CLUSTER" | "AUDIT",
) {
	const db = getServiceDb();
	const rows = await db
		.select({ id: jobs.id })
		.from(jobs)
		.where(
			and(
				eq(jobs.project_id, projectId),
				eq(jobs.environment_id, environmentId),
				eq(jobs.job_type, jobType),
				inArray(jobs.status, [...IN_FLIGHT]),
			),
		)
		.limit(1);
	return rows.length > 0;
}

/**
 * Probe the environment's cluster now — "is it still up?".
 *
 * The scheduled sweeper could already do this; a person could not. Reuses the last successful
 * DEPLOY's snapshot, because the probe reads that environment's state outputs to reach the API
 * server. An environment that was never deployed has nothing to probe.
 *
 * A refusal the user can act on is RETURNED (see {@link CanvasJobResult}).
 */
export async function queueClusterProbe(
	projectId: string,
	environmentId: string,
): Promise<CanvasJobResult> {
	const actor = await authorize("deploy", { type: "project", id: projectId });
	await assertEnvInOrg(projectId, environmentId, actor.orgId);

	const src = await lastDeploy(projectId, environmentId);
	if (!src) {
		return {
			ok: false,
			error:
				"This environment has never been deployed, so there's no cluster to probe.",
		};
	}
	// One probe at a time per environment — the sweeper enforces the same rule, and a queue of
	// identical probes tells you nothing a single one wouldn't.
	if (await hasInFlight(projectId, environmentId, "PROBE_CLUSTER")) {
		return {
			ok: false,
			error: "A cluster probe is already running for this environment.",
		};
	}
	const quota = await jobQuotaRefusal(actor.orgId);
	if (quota) return { ok: false, error: quota };

	const jobId = await withActorScope(actor, async (tx) => {
		const [job] = await tx
			.insert(jobs)
			.values(signedJob({
				user_id: src.user_id,
				project_id: projectId,
				environment_id: environmentId,
				cloud_identity_id: src.cloud_identity_id,
				job_type: "PROBE_CLUSTER",
				initiated_by: "user",
				config_snapshot: src.config_snapshot,
				status: "QUEUED",
			}))
			.returning({ id: jobs.id });
		return job.id;
	});

	notifyScaler();
	return { ok: true, jobId };
}

/**
 * Audit this environment — run the verify engine over its LATEST plan.
 *
 * `queueAudit` already existed, but it took a plan JSON you had to supply yourself (the "bring your
 * own infrastructure" flow). There was no way to say "audit what I have". This finds the
 * environment's most recent successful PLAN, and audits exactly that.
 *
 * A plan is required, and that's the honest constraint: auditing is a judgement about a concrete
 * set of resources, and without a plan there is nothing concrete to judge.
 *
 * A refusal the user can act on is RETURNED (see {@link CanvasJobResult}).
 */
export async function queueEnvironmentAudit(
	projectId: string,
	environmentId: string,
): Promise<CanvasJobResult> {
	const actor = await authorize("audit", { type: "project", id: projectId });
	await assertEnvInOrg(projectId, environmentId, actor.orgId);

	const db = getServiceDb();
	const [plan] = await db
		.select({ metadata: jobs.execution_metadata })
		.from(jobs)
		.where(
			and(
				eq(jobs.project_id, projectId),
				eq(jobs.environment_id, environmentId),
				eq(jobs.job_type, "PLAN"),
				// A destroy plan (#7455) describes tearing the environment down, not the design.
				eq(jobs.destroy_plan, false),
				eq(jobs.status, "SUCCESS"),
			),
		)
		.orderBy(desc(jobs.created_at))
		.limit(1);

	const planResult = plan?.metadata?.plan_result;
	if (!planResult) {
		return {
			ok: false,
			error: "Run a plan first — there's nothing to audit yet.",
		};
	}
	if (await hasInFlight(projectId, environmentId, "AUDIT")) {
		return {
			ok: false,
			error: "An audit is already running for this environment.",
		};
	}
	const quota = await jobQuotaRefusal(actor.orgId);
	if (quota) return { ok: false, error: quota };

	const jobId = await withActorScope(actor, async (tx) => {
		const [job] = await tx
			.insert(jobs)
			.values(signedJob({
				user_id: actor.userId,
				project_id: projectId,
				initiated_by: "user",
				environment_id: environmentId,
				job_type: "AUDIT",
				status: "QUEUED",
				config_snapshot: {
					audit_kind: "plan",
					audit_input:
						typeof planResult === "string"
							? planResult
							: JSON.stringify(planResult),
				},
			}))
			.returning({ id: jobs.id });
		return job.id;
	});

	notifyScaler();
	return { ok: true, jobId };
}

// ── The console's mutation contract (ADR 0005 §D4, #6119) ───────────────────────────────────────
//
// The Run menu calls these, through `useActionMutation`: each runs the function above and answers an
// `ActionResult` — a returned refusal ("a probe is already running") as a `conflict` whose sentence
// is shown verbatim, an environment outside the actor's org as `not-found`.

const environmentJobInput = z.object({
	projectId: z.string().uuid(),
	environmentId: z.string().uuid(),
});

/** Queues a cluster probe of the environment; answers the queued job. */
export async function queueClusterProbeAction(raw: z.input<typeof environmentJobInput>) {
	return defineAction({
		input: environmentJobInput,
		run: async ({ input }) => {
			const { jobId } = await returnedRefusalAsConflict(() =>
				queueClusterProbe(input.projectId, input.environmentId),
			);
			return { jobId };
		},
	})(raw);
}

/** Queues an audit of the environment's latest plan; answers the queued job. */
export async function queueEnvironmentAuditAction(raw: z.input<typeof environmentJobInput>) {
	return defineAction({
		input: environmentJobInput,
		run: async ({ input }) => {
			const { jobId } = await returnedRefusalAsConflict(() =>
				queueEnvironmentAudit(input.projectId, input.environmentId),
			);
			return { jobId };
		},
	})(raw);
}

/** One row in the canvas's activity rail. */
export interface EnvironmentJob {
	id: string;
	type: ProvisionJobType;
	status: ProvisionJobStatus;
	createdAt: string;
	error: string | null;
}

/**
 * One page of an environment's jobs, newest first: the shared keyset page (`lib/queries/keyset.ts`,
 * LST-10 #7492) — `nextCursor` is the opaque cursor for the page after it (null on the last), there
 * are no facets, and `universeEmpty` answers on page one only.
 */
export type EnvironmentJobsPage = KeysetListPage<EnvironmentJob, null>;
