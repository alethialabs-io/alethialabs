// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The server facts behind the path to a first cluster: the setup guide's seven steps
// (`workspace.setupGuide`) and the Clusters page's empty state (org and project scope) read them
// from here, so the panel and the page cannot disagree about which step is next.
//
// Everything is a durable server fact, never a click: a verified or verifying cloud account, a
// project, a PLAN job and its stored result, a DEPLOY job, a GitHub App installation, a member, an
// invitation, an agent grant. Each query is bounded by the org; the project-level facts are read
// only for a project the caller may view (the callers pass the PDP's answer).
//
// WHAT "WORK FROM A TERMINAL OR AN AGENT" READS, and what it cannot. A CLI device login leaves no
// durable row: `cli_logins` is deleted by the exchange (app/api/auth/cli/exchange/route.ts) and the
// refresh token it mints is a signed JWT nothing stores. So the step is done by the nearest true
// facts: an unrevoked MCP grant (`agent_oauth_grants`), an unrevoked CLI service token
// (`cli_service_tokens`), or a recorded agent call made through the CLI, MCP or a service token
// (`agent_tool_calls`). A person who signed in with `alethia login` and only ran plain commands is
// not seen by it.

import "server-only";

import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/lib/db";
import {
	agentOauthGrants,
	agentToolCalls,
	cliServiceTokens,
	cloudIdentities,
	type CloudProvider,
	gitInstallations,
	gitInstallRequests,
	invitation,
	jobs,
	member,
	projectEnvironments,
	projects,
} from "@/lib/db/schema";
import { parsePlanJSON } from "@/lib/plan/parse-plan";
import { readPlanCostTotals } from "@/lib/plan/plan-cost";

/** A job that has not ended. */
const IN_FLIGHT = ["QUEUED", "CLAIMED", "PROCESSING"] as const;

/**
 * How many pending invitations the guide reads, newest first. The invite step needs only "is there
 * one", the newest address and whether there are others, so the read is bounded rather than counted.
 */
const PENDING_INVITES_READ = 2;

/** How many of a project's environments the empty state's preview of the list shows. */
const FIRST_RUN_ENVIRONMENTS = 4;

/** Where the org's cloud connection stands: none, a check running, or a verified account. */
export type CloudStep = "none" | "verifying" | "verified";

/** The cloud account the first step names: the verified one, else the one being checked. */
export interface CloudAccountFact {
	provider: CloudProvider;
	/** The account or principal the probe authenticated as; null until a probe has said. */
	accountId: string | null;
}

/** A project's previews (PLAN jobs), as far as the path to a first cluster needs them. */
interface FirstRunPreview {
	/** `running` while the latest PLAN has not ended; `done` once any PLAN succeeded. */
	state: "none" | "running" | "done";
	/** The running PLAN, to link to; null otherwise. */
	jobId: string | null;
	/** The environment the last successful PLAN previewed — where "Review and deploy" goes. */
	environmentId: string | null;
	environmentName: string | null;
	/**
	 * Resources the last successful plan creates, read strictly from its stored OpenTofu plan; null
	 * when the plan result is absent or unreadable, or the project has deployed already (not read).
	 */
	creates: number | null;
	/** The plan's estimated monthly total after it, from its stored breakdown; null when unpriced. */
	totalMonthly: number | null;
	/** ISO 4217 of `totalMonthly`; null with it. */
	currency: string | null;
}

/** A project's deploys (DEPLOY jobs), as far as the path to a first cluster needs them. */
interface FirstRunDeploy {
	/**
	 * `running` while the latest DEPLOY has not ended; `failed` when it failed and none ever
	 * succeeded; `done` once any DEPLOY succeeded.
	 */
	state: "none" | "running" | "failed" | "done";
	/** The latest DEPLOY when it is running or failed; null otherwise. */
	jobId: string | null;
	environmentName: string | null;
	/** When that job was queued (running) or last changed (failed), ISO 8601. */
	at: string | null;
}

/** One environment of the project, for the empty state's preview of the list. */
interface FirstRunEnvironment {
	id: string;
	name: string;
	region: string;
}

/** What the path to a first cluster knows about one project. */
export interface ProjectFirstRun {
	project: { id: string; slug: string; name: string };
	/** The cloud of the project's account; null when it has none yet. */
	provider: CloudProvider | null;
	/** The default environment first, at most {@link FIRST_RUN_ENVIRONMENTS}. */
	environments: FirstRunEnvironment[];
	preview: FirstRunPreview;
	deploy: FirstRunDeploy;
}

/** The org-wide facts of the setup guide, before the edition's entitlement and offered clouds. */
interface OrgSetupFacts {
	cloud: CloudStep;
	cloudAccount: CloudAccountFact | null;
	hasProject: boolean;
	/** Any PLAN in the org succeeded. */
	hasPreviewed: boolean;
	/** Any DEPLOY in the org succeeded (a permanent record: it stays true after a destroy). */
	hasProvisioned: boolean;
	/** The project the path points at, among those the caller may view; null when there is none. */
	focus: ProjectFirstRun | null;
	git: "none" | "pending" | "active";
	terminal: boolean;
	memberCount: number;
	/** Invitations sent and not yet accepted, declined or expired — counted up to 2 (one, or more). */
	pendingInvites: number;
	/** The address of the newest of those invitations; null when there is none. */
	newestPendingInviteEmail: string | null;
}

/** A job row as the derivations below read it. */
interface JobFact {
	id: string;
	status: string;
	environmentId: string | null;
	environmentName: string | null;
	createdAt: Date;
	updatedAt: Date;
}

/**
 * The cloud step from the one identity row that decides it (verified first, then the most recent).
 * A `pending` row is NOT a check in progress: viewing the Connectors page pre-creates one per cloud
 * (`initIdentity`). `testing` is the status a verification writes while it runs.
 */
export function cloudStepOf(row: { verified: boolean; status: string } | null): CloudStep {
	if (!row) return "none";
	if (row.verified) return "verified";
	return row.status === "testing" ? "verifying" : "none";
}

/** The preview state from the latest PLAN and the last successful one. */
export function previewStateOf(latest: JobFact | null, lastSuccess: JobFact | null): FirstRunPreview["state"] {
	if (latest && isInFlight(latest.status)) return "running";
	return lastSuccess ? "done" : "none";
}

/** The deploy state from the latest DEPLOY and whether any DEPLOY ever succeeded. */
export function deployStateOf(latest: JobFact | null, anySuccess: boolean): FirstRunDeploy["state"] {
	if (latest && isInFlight(latest.status)) return "running";
	if (anySuccess) return "done";
	return latest?.status === "FAILED" ? "failed" : "none";
}

/** Whether a job status is one that has not ended. */
function isInFlight(status: string): boolean {
	return IN_FLIGHT.some((s) => s === status);
}

// Strict, as the job page's result block reads it (app/(private)/[org]/~/jobs/[id]/job-result.ts):
// `parsePlanJSON` is lenient by design, and a garbled plan result must not read as "creates 0".
// A result with `format_version` and no `resource_changes` is a plan with nothing to change.
const countablePlanSchema = z.object({
	resource_changes: z.array(z.object({ change: z.object({ actions: z.array(z.string()) }) })).optional(),
	format_version: z.string().optional(),
});

/** Resources a stored plan result creates (replacements excluded); null when it is not a readable plan. */
export function planCreatesOf(raw: unknown): number | null {
	const plan = countablePlanSchema.safeParse(raw);
	if (!plan.success) return null;
	if (plan.data.resource_changes === undefined) return plan.data.format_version === undefined ? null : 0;
	const record = z.record(z.string(), z.unknown()).safeParse(raw);
	return record.success ? parsePlanJSON(record.data).counts.create : null;
}

/** The columns every job read below selects, with its environment's name. */
function jobColumns() {
	return {
		id: jobs.id,
		status: jobs.status,
		environmentId: jobs.environment_id,
		environmentName: projectEnvironments.name,
		createdAt: jobs.created_at,
		updatedAt: jobs.updated_at,
	};
}

/** The latest job of `type` on the project, optionally only successful ones. */
async function latestJob(
	db: Db,
	orgId: string,
	projectId: string,
	type: "PLAN" | "DEPLOY",
	successOnly: boolean,
): Promise<JobFact | null> {
	const [row] = await db
		.select(jobColumns())
		.from(jobs)
		.leftJoin(projectEnvironments, eq(projectEnvironments.id, jobs.environment_id))
		.where(
			and(
				eq(jobs.org_id, orgId),
				eq(jobs.project_id, projectId),
				eq(jobs.job_type, type),
				successOnly ? eq(jobs.status, "SUCCESS") : undefined,
			),
		)
		.orderBy(desc(jobs.created_at), desc(jobs.id))
		.limit(1);
	return row ?? null;
}

/**
 * The path-to-a-first-cluster facts of one project in `orgId`, or null when the org has no such
 * project (or it has no slug, so nothing can link to it). The caller decides whether the actor may
 * view it. The stored plan result — the one large value here — is read only while the project has
 * never deployed, which is the only time the empty state shows it.
 */
export async function readProjectFirstRun(db: Db, orgId: string, projectId: string): Promise<ProjectFirstRun | null> {
	const [project, environments, latestPlan, lastPlan, latestDeploy, deployed] = await Promise.all([
		db
			.select({
				id: projects.id,
				slug: projects.slug,
				name: projects.project_name,
				region: projects.region,
				provider: cloudIdentities.provider,
			})
			.from(projects)
			.leftJoin(cloudIdentities, eq(cloudIdentities.id, projects.cloud_identity_id))
			.where(and(eq(projects.id, projectId), eq(projects.org_id, orgId)))
			.limit(1)
			.then((rows) => rows[0] ?? null),
		db
			.select({ id: projectEnvironments.id, name: projectEnvironments.name, region: projectEnvironments.region })
			.from(projectEnvironments)
			.where(eq(projectEnvironments.project_id, projectId))
			.orderBy(desc(projectEnvironments.is_default), asc(projectEnvironments.created_at))
			.limit(FIRST_RUN_ENVIRONMENTS),
		latestJob(db, orgId, projectId, "PLAN", false),
		latestJob(db, orgId, projectId, "PLAN", true),
		latestJob(db, orgId, projectId, "DEPLOY", false),
		db
			.select({ n: count() })
			.from(jobs)
			.where(
				and(
					eq(jobs.org_id, orgId),
					eq(jobs.project_id, projectId),
					eq(jobs.job_type, "DEPLOY"),
					eq(jobs.status, "SUCCESS"),
				),
			)
			.then((rows) => (rows[0]?.n ?? 0) > 0),
	]);
	if (!project || !project.slug) return null;

	const deployState = deployStateOf(latestDeploy, deployed);
	let summary: { creates: number | null; totalMonthly: number | null; currency: string | null } = {
		creates: null,
		totalMonthly: null,
		currency: null,
	};
	if (lastPlan && deployState !== "done") {
		const [stored] = await db
			.select({
				plan: sql<unknown>`${jobs.execution_metadata} -> 'plan_result'`,
				cost: sql<unknown>`${jobs.execution_metadata} -> 'cost_breakdown'`,
			})
			.from(jobs)
			.where(and(eq(jobs.id, lastPlan.id), eq(jobs.org_id, orgId)))
			.limit(1);
		const totals = readPlanCostTotals(stored?.cost);
		const priced = totals !== null && totals.totalMonthly !== null;
		summary = {
			creates: planCreatesOf(stored?.plan),
			totalMonthly: priced ? totals.totalMonthly : null,
			currency: priced ? totals.currency : null,
		};
	}

	const failedOrRunning = deployState === "running" || deployState === "failed";
	return {
		project: { id: project.id, slug: project.slug, name: project.name },
		provider: project.provider,
		environments: environments.map((e) => ({ id: e.id, name: e.name, region: e.region ?? project.region })),
		preview: {
			state: previewStateOf(latestPlan, lastPlan),
			jobId: latestPlan && isInFlight(latestPlan.status) ? latestPlan.id : null,
			environmentId: lastPlan?.environmentId ?? null,
			environmentName: lastPlan?.environmentName ?? null,
			...summary,
		},
		deploy: {
			state: deployState,
			jobId: failedOrRunning ? (latestDeploy?.id ?? null) : null,
			environmentName: failedOrRunning ? (latestDeploy?.environmentName ?? null) : null,
			at:
				deployState === "running"
					? (latestDeploy?.createdAt.toISOString() ?? null)
					: deployState === "failed"
						? (latestDeploy?.updatedAt.toISOString() ?? null)
						: null,
		},
	};
}

/**
 * The project the org-wide path points at, among `viewable`: the one whose PLAN or DEPLOY ran most
 * recently, else the first one created. Null when the caller may view no project with a slug.
 */
async function focusProjectId(db: Db, orgId: string, viewable: readonly string[]): Promise<string | null> {
	if (viewable.length === 0) return null;
	const ids = [...viewable];
	const [recent] = await db
		.select({ id: jobs.project_id })
		.from(jobs)
		.innerJoin(projects, eq(projects.id, jobs.project_id))
		.where(
			and(
				eq(jobs.org_id, orgId),
				inArray(jobs.project_id, ids),
				inArray(jobs.job_type, ["PLAN", "DEPLOY"]),
				isNotNull(projects.slug),
			),
		)
		.orderBy(desc(jobs.created_at))
		.limit(1);
	if (recent?.id) return recent.id;
	const [first] = await db
		.select({ id: projects.id })
		.from(projects)
		.where(and(eq(projects.org_id, orgId), inArray(projects.id, ids), isNotNull(projects.slug)))
		.orderBy(asc(projects.created_at))
		.limit(1);
	return first?.id ?? null;
}

/** A count query's answer as a number. */
function n(rows: { n: number }[]): number {
	return rows[0]?.n ?? 0;
}

/**
 * Every org-wide fact of the setup guide in one pass of small, org-bounded queries, plus the focus
 * project's facts. `viewableProjectIds` is the PDP's list for the caller: a project it may not view
 * is never the one named.
 */
export async function readOrgSetupFacts(
	db: Db,
	orgId: string,
	viewableProjectIds: readonly string[],
): Promise<OrgSetupFacts> {
	const now = new Date();
	const [cloudRow, projectRows, previewRows, deployRows, memberRows, inviteRows, gitRows, requestRows, terminal, focusId] =
		await Promise.all([
			db
				.select({
					provider: cloudIdentities.provider,
					verified: sql<boolean>`coalesce(${cloudIdentities.is_verified}, false)`,
					status: cloudIdentities.status,
					accountId: cloudIdentities.verified_account_id,
				})
				.from(cloudIdentities)
				.where(
					and(
						eq(cloudIdentities.org_id, orgId),
						or(eq(cloudIdentities.is_verified, true), eq(cloudIdentities.status, "testing")),
					),
				)
				.orderBy(sql`coalesce(${cloudIdentities.is_verified}, false) desc`, desc(cloudIdentities.updated_at))
				.limit(1)
				.then((rows) => rows[0] ?? null),
			db.select({ n: count() }).from(projects).where(eq(projects.org_id, orgId)),
			db
				.select({ n: count() })
				.from(jobs)
				.where(and(eq(jobs.org_id, orgId), eq(jobs.status, "SUCCESS"), eq(jobs.job_type, "PLAN"))),
			db
				.select({ n: count() })
				.from(jobs)
				.where(and(eq(jobs.org_id, orgId), eq(jobs.status, "SUCCESS"), eq(jobs.job_type, "DEPLOY"))),
			db.select({ n: count() }).from(member).where(eq(member.organizationId, orgId)),
			db
				.select({ email: invitation.email })
				.from(invitation)
				.where(and(eq(invitation.organizationId, orgId), eq(invitation.status, "pending"), gt(invitation.expiresAt, now)))
				.orderBy(desc(invitation.createdAt))
				.limit(PENDING_INVITES_READ),
			db
				.select({ status: gitInstallations.status })
				.from(gitInstallations)
				.where(and(eq(gitInstallations.org_id, orgId), inArray(gitInstallations.status, ["active", "pending_owner"]))),
			db
				.select({ n: count() })
				.from(gitInstallRequests)
				.where(
					and(
						eq(gitInstallRequests.org_id, orgId),
						isNull(gitInstallRequests.resolution),
						gt(gitInstallRequests.expires_at, now),
					),
				),
			readTerminalFact(db, orgId),
			focusProjectId(db, orgId, viewableProjectIds),
		]);

	const git = gitRows.some((r) => r.status === "active")
		? "active"
		: gitRows.length > 0 || n(requestRows) > 0
			? "pending"
			: "none";
	const cloud = cloudStepOf(cloudRow);
	return {
		cloud,
		cloudAccount: cloudRow && cloud !== "none" ? { provider: cloudRow.provider, accountId: cloudRow.accountId } : null,
		hasProject: n(projectRows) > 0,
		hasPreviewed: n(previewRows) > 0,
		hasProvisioned: n(deployRows) > 0,
		focus: focusId ? await readProjectFirstRun(db, orgId, focusId) : null,
		git,
		terminal,
		memberCount: n(memberRows),
		pendingInvites: inviteRows.length,
		newestPendingInviteEmail: inviteRows[0]?.email ?? null,
	};
}

/** Whether the org works from a terminal or an agent — see the header for what this can see. */
async function readTerminalFact(db: Db, orgId: string): Promise<boolean> {
	const [grants, tokens, calls] = await Promise.all([
		db
			.select({ id: agentOauthGrants.id })
			.from(agentOauthGrants)
			.where(and(eq(agentOauthGrants.org_id, orgId), isNull(agentOauthGrants.revoked_at)))
			.limit(1),
		db
			.select({ id: cliServiceTokens.id })
			.from(cliServiceTokens)
			.where(and(eq(cliServiceTokens.organization_id, orgId), isNull(cliServiceTokens.revoked_at)))
			.limit(1),
		db
			.select({ id: agentToolCalls.id })
			.from(agentToolCalls)
			.where(
				and(
					eq(agentToolCalls.org_id, orgId),
					inArray(agentToolCalls.credential, ["cli_session", "agent_oauth", "service_token"]),
				),
			)
			.limit(1),
	]);
	return grants.length > 0 || tokens.length > 0 || calls.length > 0;
}
