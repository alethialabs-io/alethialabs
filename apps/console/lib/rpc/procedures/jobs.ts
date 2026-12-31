// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { presetRange } from "@repo/ui/range";
import { and, asc, desc, eq, inArray, isNull, lt, or } from "drizzle-orm";
import { z } from "zod";
import { JOB_FINISHED_STATUSES, JOB_LOG_SETTLE_MS } from "@/components/jobs/job-log-contract";
import { ActionRefusal } from "@/lib/actions/result";
import { getPdp } from "@/lib/authz";
import { authorize } from "@/lib/authz/guard";
import type { Actor, BulkCheck } from "@/lib/authz/types";
import { deploymentMode } from "@/lib/billing/config";
import { getServiceDb, type Tx, withScope } from "@/lib/db";
import { applyApprovals, jobLogs, jobs, projectCluster, projectEnvironments, projects, runners } from "@/lib/db/schema";
import { buildJobChanges, type ChangeJobRef, type JobChanges } from "@/lib/jobs/changes";
import { permissionToCancel, rerunRouteOf } from "@/lib/jobs/operation";
import { redactJobRow } from "@/lib/jobs/redact-snapshot";
import { type JobRelated, readJobRelated, readJobRelatedAs } from "@/lib/jobs/related";
import {
	findInJobLog,
	LOG_FIND_MAX_CHARS,
	LOG_FIND_MIN_CHARS,
	LOG_WINDOW_MAX_LINES,
	readJobLogWindow,
} from "@/lib/jobs/log-reads";
import { staffSwitchedOff } from "@/lib/entitlements/ledger";
import { jobVisibleTo } from "@/lib/jobs/visibility";
import { mayReadScanJob } from "@/lib/proposals/scan-access";
import { type JobsFilterQuery, queryJobsAttention, queryJobsPage } from "@/lib/queries/jobs";
import {
	KEYSET_DEFAULT_LIMIT,
	KEYSET_MAX_LIMIT,
	type KeysetPageRequest,
	keysetPageInput,
} from "@/lib/queries/keyset";
import { query } from "@/lib/rpc/base";
import { type ApprovalSheet, readApprovalSheet } from "@/lib/rpc/procedures/approvals";
import { jobsPageInput } from "@/lib/rpc/inputs/jobs";

// THE JOBS DOMAIN'S READS (ADR 0005 D1, #6121). The bodies live here, not in a `"use server"`
// module: each is a plain server function the procedures below serve over GET, and that the
// server-side callers (the assistant's read tools) call in-process.
//
// Every read applies `jobVisibleTo` (lib/jobs/visibility.ts): job visibility follows project
// visibility, so a reader who may not view a project sees none of its jobs here.

/**
 * What the jobs list is asked: its filters (`lib/queries/jobs.ts`) plus its SCOPE, the project
 * whose list this is — not a filter (lib/query/README.md, "Scope is a predicate, never a filter"):
 * it narrows the rows and the facet counts alike, so a project's list never offers or counts
 * another project's jobs.
 */
export interface JobsQuery extends JobsFilterQuery {
	projectId?: string;
}

/** The refusal every by-id read gives for a job the reader cannot see — absent or not visible alike. */
function jobNotFound(): ActionRefusal {
	return new ActionRefusal("not-found", "Job not found.");
}

/** A page `limit` for an in-process caller: the default when absent or unusable, never above the max. */
function pageLimit(limit?: number): number {
	if (limit === undefined || !Number.isFinite(limit) || limit < 1) return KEYSET_DEFAULT_LIMIT;
	return Math.min(Math.floor(limit), KEYSET_MAX_LIMIT);
}

/**
 * The jobs list read (#578, keyset paging #7483): the reader's visible jobs — in one project on a
 * project's list — as one keyset page through `queryJobsPage` (lib/queries/jobs.ts), which holds the
 * rows pass, the facet pass and which predicates each one sees. Visibility is the SCOPE: it reaches
 * both passes, so a hidden project's jobs are neither listed nor counted in a facet.
 */
export async function readJobsPage(q: JobsQuery = {}, page: Partial<KeysetPageRequest> = {}) {
	const actor = await authorize("view", { type: "job" });
	const visible = await jobVisibleTo(actor);
	const { projectId, ...filters } = q;
	return withScope({ ownerId: actor.userId, orgId: actor.orgId }, (tx) =>
		queryJobsPage(tx, { visible, projectId }, filters, { cursor: page.cursor, limit: pageLimit(page.limit) }),
	);
}

/**
 * The jobs that need attention (the page's pinned group, `queryJobsAttention`), under the same
 * visibility scope and filters as {@link readJobsPage}. Bounded by the rule's candidate cap.
 */
export async function readJobsAttention(q: JobsQuery = {}) {
	const actor = await authorize("view", { type: "job" });
	const visible = await jobVisibleTo(actor);
	const { projectId, ...filters } = q;
	return withScope({ ownerId: actor.userId, orgId: actor.orgId }, (tx) => queryJobsAttention(tx, { visible, projectId }, filters));
}

/**
 * One job by id, with its project's name and slug and its environment's name (the joins the list
 * uses), or null when there is no such job visible to the reader.
 */
export async function readJob(jobId: string) {
	const actor = await authorize("view", { type: "job", id: jobId });
	const visible = await jobVisibleTo(actor);
	return withScope({ ownerId: actor.userId, orgId: actor.orgId }, async (tx) => {
		const [row] = await tx
			.select({
				job: jobs,
				project_name: projects.project_name,
				project_slug: projects.slug,
				environment_name: projectEnvironments.name,
			})
			.from(jobs)
			.leftJoin(projects, eq(jobs.project_id, projects.id))
			.leftJoin(projectEnvironments, eq(jobs.environment_id, projectEnvironments.id))
			.where(and(eq(jobs.id, jobId), visible))
			.limit(1);
		if (!row) return null;
		return {
			...redactJobRow(row.job),
			project_name: row.project_name ?? null,
			project_slug: row.project_slug ?? null,
			environment_name: row.environment_name ?? null,
		};
	});
}

/**
 * The request to deploy or destroy from a reviewed plan, as the plan's page and the deploy it started
 * show it: what was asked for, where the request stands, and until when a person can still decide it.
 * Who asked, the requester's note and who decided are the Approval tab's own read
 * (`jobs.approvalReview`), which only that tab pays for.
 */
export interface JobApproval {
	/** The request's id: the approvals page opens its decision sheet from it (`approvalsPath`). */
	id: string;
	/** The reviewed plan the request is for. */
	plan_job_id: string | null;
	/** The plan file's SHA-256 the run is bound to (seam S0). A digest, not a secret: the agent shows it too. */
	plan_sha256: string;
	operation: (typeof applyApprovals.$inferSelect)["operation"];
	status: (typeof applyApprovals.$inferSelect)["status"];
	requested_at: string;
	expires_at: string;
	decided_at: string | null;
	/** The job the approval started, once it has been used. */
	consumed_job_id: string | null;
}

/**
 * What the reader may do to a job from its page — the write side of permission-denied
 * (components/errors/manage-gate.ts): each answer is the question the write itself asks, so a
 * control is disabled with its reason instead of enabled and then refused.
 */
export interface JobControls {
	/** `cancelJob`: `edit` on the job, and the permission its operation takes on its target. */
	cancel: boolean;
	/** `rerunJob`: the project's plan or deploy permission, or `create` on the org's jobs for a copy. */
	rerun: boolean;
	/** `applyPlan`: `deploy` on the plan's project. */
	deploy: boolean;
	/** `planEnvironmentAction` from a drift check ("to put it back, re-plan"): `plan` on its project. */
	plan: boolean;
}

/**
 * The reader's {@link JobControls} for one job: every question each control's write asks, put to
 * the PDP in one batch. A control whose target cannot be named, or that this kind of job does not
 * have, is false without a question.
 */
async function readJobControls(
	actor: Actor,
	job: Pick<typeof jobs.$inferSelect, "id" | "job_type" | "project_id" | "environment_id" | "config_snapshot">,
): Promise<JobControls> {
	const cancelTarget = permissionToCancel(job);
	const cancelChecks: BulkCheck[] | null =
		cancelTarget === null
			? [{ action: "edit", resource: { type: "job", id: job.id } }]
			: cancelTarget.id === null
				? null
				: [
						{ action: "edit", resource: { type: "job", id: job.id } },
						{ action: cancelTarget.action, resource: { type: cancelTarget.type, id: cancelTarget.id } },
					];
	const route = rerunRouteOf(job);
	const rerunChecks: BulkCheck[] | null =
		route.kind === "project"
			? [{ action: route.operation, resource: { type: "project", id: route.projectId } }]
			: route.kind === "copy"
				? [{ action: "create", resource: { type: "job" } }]
				: null;
	const deployChecks: BulkCheck[] | null =
		job.job_type === "PLAN" && job.project_id !== null
			? [{ action: "deploy", resource: { type: "project", id: job.project_id } }]
			: null;

	const planChecks: BulkCheck[] | null =
		job.job_type === "DETECT_DRIFT" && job.project_id !== null && job.environment_id !== null
			? [{ action: "plan", resource: { type: "project", id: job.project_id } }]
			: null;

	const groups = [cancelChecks, rerunChecks, deployChecks, planChecks];
	const checks = groups.flatMap((group) => group ?? []);
	const decisions = checks.length === 0 ? [] : await getPdp().bulkCheck(actor, checks);
	// The decisions come back in the order asked; each group takes as many as it asked.
	let next = 0;
	const [cancel, rerun, deploy, plan] = groups.map((group) => {
		if (group === null) return false;
		const answers = decisions.slice(next, next + group.length);
		next += group.length;
		return answers.length === group.length && answers.every((decision) => decision.allowed);
	});
	return { cancel: cancel === true, rerun: rerun === true, deploy: deploy === true, plan: plan === true };
}

/**
 * Who ran a job, as its page names it (#9322): the org's OWN runner (`self`) or an Alethia-operated
 * one (`managed`), and the runner's name when this reader may see it.
 *
 * `name` is null for a managed runner on the hosted control plane. A managed runner belongs to
 * Alethia's fleet, and a hosted tenant never sees that fleet's names (`readManagedRunners` in
 * lib/rpc/procedures/runners.ts returns `[]` there for the same reason) — so the page says
 * "Alethia-hosted" and the short id, nothing more. On a self-managed deployment the operator of the
 * fleet IS the customer, so its name is theirs to read.
 */
export interface JobRunner {
	operator: (typeof runners.$inferSelect)["operator"];
	name: string | null;
}

/**
 * The runner a job ran on, or null when it has none or none this reader may name.
 *
 * The org's own runner arrives already joined (`ownName`), through the tenant path: RLS and the
 * join's own org predicate keep another org's runner out. Only when that join found nothing is the
 * managed fleet asked, through the service path (managed rows have no org, so RLS hides them) — and
 * that read is pinned to `operator = 'managed'` with no org, so it can never return another
 * tenant's runner. A runner that is neither (deleted, or not this org's) is null: the page then
 * shows the short id alone.
 */
async function readJobRunner(runnerId: string | null, ownName: string | null): Promise<JobRunner | null> {
	if (runnerId === null) return null;
	if (ownName !== null) return { operator: "self", name: ownName };
	const [managed] = await getServiceDb()
		.select({ name: runners.name })
		.from(runners)
		.where(and(eq(runners.id, runnerId), eq(runners.operator, "managed"), isNull(runners.org_id)))
		.limit(1);
	if (!managed) return null;
	return { operator: "managed", name: deploymentMode() === "hosted" ? null : managed.name };
}

/**
 * One job as its own PAGE reads it: {@link readJob}'s row, plus the things only the page needs.
 *
 * - `cluster_id` — the job's environment's cluster (`project_cluster.id`), or null when it has none.
 * - `runner` — who ran it ({@link JobRunner}), or null.
 * - `can` — what this reader may do to the job ({@link JobControls}).
 * - `approval` — for a succeeded PLAN, the newest request to deploy or destroy from it, or null
 *   when nobody has asked. A request waits for a person for up to the organization's approval
 *   window (60 minutes by default), and the plan's page is where that wait is visible. Every other
 *   job reads `approval: null` without a query.
 *
 * Null when there is no such job visible to the reader. It is a separate reader, not more fields
 * on `readJob`, because `readJob` also answers the plan-apply action and the assistant's `get_job`,
 * neither of which has a use for a page's controls.
 */
export async function readJobDetail(jobId: string) {
	const actor = await authorize("view", { type: "job", id: jobId });
	const visible = await jobVisibleTo(actor);
	const found = await withScope({ ownerId: actor.userId, orgId: actor.orgId }, async (tx) => {
		const [row] = await tx
			.select({
				job: jobs,
				project_name: projects.project_name,
				project_slug: projects.slug,
				environment_name: projectEnvironments.name,
				environment_stage: projectEnvironments.stage,
				runner_name: runners.name,
				cluster_id: projectCluster.id,
			})
			.from(jobs)
			.leftJoin(projects, eq(jobs.project_id, projects.id))
			.leftJoin(projectEnvironments, eq(jobs.environment_id, projectEnvironments.id))
			// The environment's cluster, for a deploy's "Open the cluster" link: one per environment
			// (`project_cluster` is unique on project and environment).
			.leftJoin(
				projectCluster,
				and(eq(projectCluster.project_id, jobs.project_id), eq(projectCluster.environment_id, jobs.environment_id)),
			)
			// The org's OWN runner only. RLS already hides another org's; the predicate says so here
			// too, so the join cannot name a foreign runner even on a path that bypasses RLS.
			.leftJoin(
				runners,
				and(
					eq(jobs.runner_id, runners.id),
					eq(runners.operator, "self"),
					or(eq(runners.org_id, actor.orgId), eq(runners.org_id, actor.userId)),
				),
			)
			.where(and(eq(jobs.id, jobId), visible))
			.limit(1);
		if (!row) return null;
		const approval = await readJobApprovalOf(tx, row.job);
		return { row, approval };
	});
	if (found === null) return null;
	// Asked of the row as stored: the target a permission names can sit in the snapshot.
	const can = await readJobControls(actor, found.row.job);
	const runner = await readJobRunner(found.row.job.runner_id ?? null, found.row.runner_name ?? null);
	const heldByIncident = await readHeldByIncident(found.row.job);
	return {
		...redactJobRow(found.row.job),
		project_name: found.row.project_name ?? null,
		project_slug: found.row.project_slug ?? null,
		environment_name: found.row.environment_name ?? null,
		environment_stage: found.row.environment_stage ?? null,
		cluster_id: found.row.cluster_id ?? null,
		runner,
		approval: found.approval,
		can,
		held_by_incident: heldByIncident,
	};
}

/**
 * Whether a QUEUED job waits because staff paused the organization's own runners during an incident
 * (a live staff switch-off of `byoRunners`): a job only those runners can run (it requires one, or it
 * is assigned to one). The claim holds exactly these (programmables.sql, lapsed_claim_verdict), so the
 * page can say why instead of showing a silent queue. A job the managed pool can run is not held.
 */
async function readHeldByIncident(job: {
	status: string;
	org_id: string | null;
	requires_self_runner: boolean;
	assigned_runner_id: string | null;
}): Promise<boolean> {
	if (job.status !== "QUEUED" || !job.org_id) return false;
	let onlyOwnRunners = job.requires_self_runner;
	if (!onlyOwnRunners && job.assigned_runner_id) {
		const [assigned] = await getServiceDb()
			.select({ operator: runners.operator })
			.from(runners)
			.where(eq(runners.id, job.assigned_runner_id))
			.limit(1);
		onlyOwnRunners = assigned?.operator === "self";
	}
	if (!onlyOwnRunners) return false;
	return staffSwitchedOff(job.org_id, "byoRunners");
}

/**
 * The approval request a job carries (Jobs S2): a succeeded plan reads the newest request made from
 * it; a deploy or destroy reads the request it consumed; every other job reads null without a query.
 * Call it only for a job the reader may see; the approval rows follow their plan (RLS).
 */
export async function readJobApprovalOf(
	tx: Tx,
	job: { id: string; job_type: string; status: string; approval_id: string | null },
): Promise<JobApproval | null> {
	const requestOf =
		job.job_type === "PLAN" && job.status === "SUCCESS"
			? eq(applyApprovals.plan_job_id, job.id)
			: job.approval_id
				? eq(applyApprovals.id, job.approval_id)
				: null;
	if (!requestOf) return null;
	const [request] = await tx
		.select({
			id: applyApprovals.id,
			plan_job_id: applyApprovals.plan_job_id,
			plan_sha256: applyApprovals.plan_sha256,
			operation: applyApprovals.operation,
			status: applyApprovals.status,
			created_at: applyApprovals.created_at,
			expires_at: applyApprovals.expires_at,
			decided_at: applyApprovals.decided_at,
			consumed_job_id: applyApprovals.consumed_job_id,
		})
		.from(applyApprovals)
		.where(requestOf)
		.orderBy(desc(applyApprovals.created_at))
		.limit(1);
	if (!request) return null;
	return {
		id: request.id,
		plan_job_id: request.plan_job_id,
		plan_sha256: request.plan_sha256,
		operation: request.operation,
		status: request.status,
		requested_at: request.created_at.toISOString(),
		expires_at: request.expires_at.toISOString(),
		decided_at: request.decided_at?.toISOString() ?? null,
		consumed_job_id: request.consumed_job_id,
	};
}

/**
 * What surrounds a job, for a reader outside the page (`alethia jobs get`, the remote MCP's
 * `get_resource`): its related jobs (`readJobRelatedAs`: the plan → deploy → drift chain, the re-run
 * lineage, the typical duration, design writes since) and its approval request
 * ({@link readJobApprovalOf}). Null when the job is not visible to `actor`. Read-only: nothing here
 * decides a request.
 */
export async function readJobConnectionsAs(
	actor: Actor,
	jobId: string,
): Promise<{ related: JobRelated; approval: JobApproval | null } | null> {
	const visible = await jobVisibleTo(actor);
	const found = await withScope({ ownerId: actor.userId, orgId: actor.orgId }, async (tx) => {
		const [job] = await tx
			.select({ id: jobs.id, job_type: jobs.job_type, status: jobs.status, approval_id: jobs.approval_id })
			.from(jobs)
			.where(and(eq(jobs.id, jobId), visible))
			.limit(1);
		return job ? { approval: await readJobApprovalOf(tx, job) } : null;
	});
	if (found === null) return null;
	return { related: await readJobRelatedAs(actor, jobId), approval: found.approval };
}

/** {@link readJobConnectionsAs} for the console session's actor. */
export async function readJobConnections(jobId: string) {
	return readJobConnectionsAs(await authorize("view", { type: "job", id: jobId }), jobId);
}

/** A job as the detail page reads it (see {@link readJobDetail}). */
export type JobDetail = NonNullable<Awaited<ReturnType<typeof readJobDetail>>>;

/** A job's status and error message. Refuses (not-found) a job the reader cannot see. */
export async function readJobStatus(jobId: string) {
	const actor = await authorize("view", { type: "job", id: jobId });
	const visible = await jobVisibleTo(actor);
	return withScope({ ownerId: actor.userId, orgId: actor.orgId }, async (tx) => {
		const [row] = await tx
			.select({ status: jobs.status, error_message: jobs.error_message })
			.from(jobs)
			.where(and(eq(jobs.id, jobId), visible))
			.limit(1);
		if (!row) throw jobNotFound();
		return row;
	});
}

/**
 * A plan/deploy job's outcome and execution metadata. Refuses (not-found) a job the reader cannot see,
 * and a repository scan whose results the reader may not read (lib/proposals/scan-access.ts): a scan's
 * metadata carries the repository digest the scan rule protects.
 */
export async function readPlanResult(jobId: string) {
	const actor = await authorize("view", { type: "job", id: jobId });
	const visible = await jobVisibleTo(actor);
	const row = await withScope({ ownerId: actor.userId, orgId: actor.orgId }, async (tx) => {
		const [found] = await tx
			.select({
				status: jobs.status,
				job_type: jobs.job_type,
				error_message: jobs.error_message,
				execution_metadata: jobs.execution_metadata,
				user_id: jobs.user_id,
				config_snapshot: jobs.config_snapshot,
			})
			.from(jobs)
			.where(and(eq(jobs.id, jobId), visible))
			.limit(1);
		return found;
	});
	if (!row) throw jobNotFound();
	const { user_id: userId, config_snapshot: snapshot, ...result } = row;
	if (!(await mayReadScanJob(actor, { id: jobId, job_type: row.job_type, user_id: userId, config_snapshot: snapshot }))) {
		throw jobNotFound();
	}
	return result;
}

/** A job row as a link target: its id, status and when it was created. */
function jobRef(row: { id: string; status: string; created_at: Date | null } | undefined): ChangeJobRef | null {
	return row ? { id: row.id, status: row.status, created_at: row.created_at?.toISOString() ?? null } : null;
}

/**
 * What a job's Changes tab shows (lib/jobs/changes.ts), built here so the client receives the
 * answer and never the stored plan document. A deploy or destroy reads the plan it carried out; a
 * plan reads the newest deploy or destroy that carried it out; a drift check reads the
 * environment's last successful deploy before it. Each of those is read under the same
 * visibility predicate as the job, so a linked job the reader may not see is simply absent.
 * Refuses (not-found) a job the reader cannot see.
 */
export async function readJobChanges(jobId: string): Promise<JobChanges> {
	const actor = await authorize("view", { type: "job", id: jobId });
	const visible = await jobVisibleTo(actor);
	return withScope({ ownerId: actor.userId, orgId: actor.orgId }, async (tx) => {
		const [job] = await tx
			.select({
				id: jobs.id,
				job_type: jobs.job_type,
				status: jobs.status,
				destroy_plan: jobs.destroy_plan,
				plan_job_id: jobs.plan_job_id,
				environment_id: jobs.environment_id,
				created_at: jobs.created_at,
				execution_metadata: jobs.execution_metadata,
			})
			.from(jobs)
			.where(and(eq(jobs.id, jobId), visible))
			.limit(1);
		if (!job) throw jobNotFound();
		const ref = { id: jobs.id, status: jobs.status, created_at: jobs.created_at };

		let plan: { id: string; status: string; created_at: string | null; execution_metadata: unknown } | null = null;
		if ((job.job_type === "DEPLOY" || job.job_type === "DESTROY") && job.plan_job_id) {
			const [row] = await tx
				.select({ ...ref, execution_metadata: jobs.execution_metadata })
				.from(jobs)
				.where(and(eq(jobs.id, job.plan_job_id), visible))
				.limit(1);
			if (row) {
				plan = {
					id: row.id,
					status: row.status,
					created_at: row.created_at?.toISOString() ?? null,
					execution_metadata: row.execution_metadata,
				};
			}
		}

		let appliedBy: ChangeJobRef | null = null;
		if (job.job_type === "PLAN" && job.status === "SUCCESS") {
			const [row] = await tx
				.select(ref)
				.from(jobs)
				.where(and(eq(jobs.plan_job_id, job.id), inArray(jobs.job_type, ["DEPLOY", "DESTROY"]), visible))
				.orderBy(desc(jobs.created_at))
				.limit(1);
			appliedBy = jobRef(row);
		}

		let baseline: ChangeJobRef | null = null;
		if (job.job_type === "DETECT_DRIFT" && job.status === "SUCCESS" && job.environment_id && job.created_at) {
			const [row] = await tx
				.select(ref)
				.from(jobs)
				.where(
					and(
						eq(jobs.environment_id, job.environment_id),
						eq(jobs.job_type, "DEPLOY"),
						eq(jobs.status, "SUCCESS"),
						lt(jobs.created_at, job.created_at),
						visible,
					),
				)
				.orderBy(desc(jobs.created_at))
				.limit(1);
			baseline = jobRef(row);
		}

		return buildJobChanges({ job, plan, appliedBy, baseline });
	});
}

/** One project's jobs, newest first. Empty when the reader may not view the project's jobs. */
export async function readProjectJobs(projectId: string) {
	const actor = await authorize("view", { type: "project", id: projectId });
	const visible = await jobVisibleTo(actor);
	const rows = await withScope({ ownerId: actor.userId, orgId: actor.orgId }, async (tx) =>
		tx
			.select()
			.from(jobs)
			.where(and(eq(jobs.project_id, projectId), visible))
			.orderBy(desc(jobs.created_at)),
	);
	return rows.map(redactJobRow);
}

/** How many log lines the head read returns; the page's stream resumes after the last of them. */
const JOB_LOGS_HEAD_LIMIT = 2_000;

/** One log line as the detail page renders it — the head read and the SSE stream send this shape. */
export interface JobLogLine {
	id: number;
	log_chunk: string;
	stream_type: string;
	created_at: string;
}

/** The head of a job's log: its first lines, where they end, and whether they are the whole log so far. */
export interface JobLogsHead {
	lines: JobLogLine[];
	/** The id of the last line here; the stream resumes after it. Zero when there are none. */
	lastId: number;
	/**
	 * True when these lines are the job's whole log and nothing will be added: the job finished
	 * longer ago than twice the settle window (`JOB_LOG_SETTLE_MS`; twice, to cover the gap
	 * between this server's clock and the one that stamped `completed_at`) and the read came back
	 * under its limit. The page opens no stream for such a job. False means more may follow — the
	 * job is running, has only just finished, or has more lines than the head holds — and the
	 * stream fetches the rest.
	 */
	final: boolean;
}

/**
 * The first {@link JOB_LOGS_HEAD_LIMIT} log lines of a job, oldest first, so the detail page paints
 * its log on first load; the stream then resumes after `lastId`. Refuses (not-found) a job the
 * reader cannot see.
 */
export async function readJobLogsHead(jobId: string): Promise<JobLogsHead> {
	const actor = await authorize("view", { type: "job", id: jobId });
	const visible = await jobVisibleTo(actor);
	return withScope({ ownerId: actor.userId, orgId: actor.orgId }, async (tx) => {
		const [job] = await tx
			.select({ id: jobs.id, status: jobs.status, completed_at: jobs.completed_at })
			.from(jobs)
			.where(and(eq(jobs.id, jobId), visible))
			.limit(1);
		if (!job) throw jobNotFound();
		const settled =
			JOB_FINISHED_STATUSES.has(job.status) &&
			job.completed_at != null &&
			Date.now() - job.completed_at.getTime() > 2 * JOB_LOG_SETTLE_MS;
		const rows = await tx
			.select({
				id: jobLogs.id,
				log_chunk: jobLogs.log_chunk,
				stream_type: jobLogs.stream_type,
				created_at: jobLogs.created_at,
			})
			.from(jobLogs)
			.where(eq(jobLogs.job_id, jobId))
			.orderBy(asc(jobLogs.id))
			.limit(JOB_LOGS_HEAD_LIMIT);
		const lines = rows.map((r) => ({ ...r, created_at: r.created_at.toISOString() }));
		return { lines, lastId: lines.at(-1)?.id ?? 0, final: settled && lines.length < JOB_LOGS_HEAD_LIMIT };
	});
}

/**
 * What `jobs.page` is asked: the filters and the range (`lib/rpc/inputs/jobs.ts`), the project whose
 * list this is (a scope, not a filter), and the keyset paging fields — an opaque `cursor`, decoded at
 * the boundary (a malformed one is a 400, never page one), and `limit` (default 50, refused above
 * 100). The cursor is never part of the query KEY: `useKeysetList` passes it as the page param.
 */
export const jobsPageRead = jobsPageInput.extend({
	projectId: z.uuid().optional(),
	...keysetPageInput(),
});

/** The validated shape of {@link jobsPageRead}. */
export type JobsPageRead = z.infer<typeof jobsPageRead>;

/** The filter-and-scope part of {@link JobsPageRead} — what {@link toJobsQuery} turns into a query. */
export type JobsPageFilters = Omit<JobsPageRead, "cursor" | "limit">;

/**
 * Turns the wire input into the reader's query: a preset is resolved to concrete bounds
 * HERE, at read time, so "last 12 months" means the twelve months before this read.
 */
export function toJobsQuery(input: JobsPageFilters, now: Date = new Date()): JobsQuery {
	const { range, ...filters } = input;
	const bounds =
		"preset" in range
			? (() => {
					const r = presetRange(range.preset, now);
					return { from: r.from.toISOString(), to: r.to.toISOString() };
				})()
			: range;
	return { ...filters, ...bounds };
}

/**
 * The readers the procedures below serve. The handlers call THROUGH this object, so a test of the
 * transport (tests/lib/rpc/route.test.ts) can stand in for the database without replacing the module.
 */
/** What the Approval tab reads for a job's request (Jobs S2, S5). */
export interface JobApprovalReview {
	/** The request as Approvals' decision sheet reads it, and what the reader may do with it. */
	sheet: ApprovalSheet;
	/** The organization's approval window in minutes: how long the request was open for. */
	window_minutes: number;
}

/**
 * The Approval tab's read for job `jobId`: the request the job is about (its plan's newest, or the one
 * a deploy consumed), through the same sheet Approvals decides with. Null when the job is not visible
 * or has no request.
 */
async function readJobApprovalReview(jobId: string): Promise<JobApprovalReview | null> {
	const job = await readJobDetail(jobId);
	if (!job?.approval) return null;
	const sheet = await readApprovalSheet(job.approval.id);
	if (!sheet) return null;
	const { approval } = sheet;
	const window_minutes = Math.round((new Date(approval.expires_at).getTime() - new Date(approval.created_at).getTime()) / 60_000);
	// Who can decide it rides on the sheet (`deciders`), asked once, as Approvals asks it.
	return { sheet, window_minutes };
}

export const jobsReaders = {
	page: readJobsPage,
	detail: readJobDetail,
	status: readJobStatus,
	planResult: readPlanResult,
	changes: readJobChanges,
	logsHead: readJobLogsHead,
	logFind: findInJobLog,
	logWindow: readJobLogWindow,
	approvalReview: readJobApprovalReview,
	related: readJobRelated,
	project: readProjectJobs,
};

/** A job addressed by id. */
const byJob = z.object({ id: z.uuid() });

/**
 * The jobs domain's read procedures (ADR 0005 D1). Each is a GET; the actor comes from the request
 * address, bound by the `query` base.
 */
export const jobsRouter = {
	/** The jobs list: one keyset page of filtered rows; on the first page, facet counts and `universeEmpty`. */
	page: query.input(jobsPageRead).handler(({ input }) => {
		const { cursor, limit, ...filters } = input;
		return jobsReaders.page(toJobsQuery(filters), { cursor, limit });
	}),
	/** One job as its page reads it: names, the reader's controls, a plan's approval; null when not visible. */
	detail: query.input(byJob).handler(({ input }) => jobsReaders.detail(input.id)),
	/** A job's status and error. */
	status: query.input(byJob).handler(({ input }) => jobsReaders.status(input.id)),
	/** A plan/deploy job's outcome. */
	planResult: query.input(byJob).handler(({ input }) => jobsReaders.planResult(input.id)),
	/** What a job's Changes tab shows: its resources, apply states, cost and checks, or its drift. */
	changes: query.input(byJob).handler(({ input }) => jobsReaders.changes(input.id)),
	/** The head of a job's log, for first paint. */
	logsHead: query.input(byJob).handler(({ input }) => jobsReaders.logsHead(input.id)),
	/** The numbers of the log lines that contain a text, over the whole log (Jobs S7). */
	logFind: query
		.input(byJob.extend({ text: z.string().trim().min(LOG_FIND_MIN_CHARS).max(LOG_FIND_MAX_CHARS) }))
		.handler(({ input }) => jobsReaders.logFind(input.id, input.text)),
	/** Up to 2,000 log lines from a line number on (Jobs S7). */
	logWindow: query
		.input(byJob.extend({ from: z.number().int().min(1), limit: z.number().int().min(1).max(LOG_WINDOW_MAX_LINES).default(LOG_WINDOW_MAX_LINES) }))
		.handler(({ input }) => jobsReaders.logWindow(input.id, input.from, input.limit)),
	/** The request a job is about, as the Approval tab shows it, with who can decide it (Jobs S2, S5). */
	approvalReview: query.input(byJob).handler(({ input }) => jobsReaders.approvalReview(input.id)),
	/** A job's plan → deploy → drift chain, its re-run lineage and its kind's typical run time (Jobs S9, S11). */
	related: query.input(byJob).handler(({ input }) => jobsReaders.related(input.id)),
	/** One project's jobs. */
	project: query
		.input(z.object({ projectId: z.uuid() }))
		.handler(({ input }) => jobsReaders.project(input.projectId)),
};
