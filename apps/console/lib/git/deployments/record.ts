// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EACH APPLY OF A GIT-MANAGED PROJECT IS ONE GITHUB DEPLOYMENT WITH A FINAL STATUS (spec
// git-app-pr-loop.md §4.4, §9 risk 5, decision M19; GIT-G12).
//
//   DEPLOY job PROCESSING  → the Deployment is created on the synced commit, status `in_progress`
//   DEPLOY job SUCCESS     → `success` (earlier Deployments of the environment go inactive)
//   DEPLOY job FAILED      → `failure`
//   DEPLOY job CANCELLED   → `error`
//
// It does not matter which road queued the DEPLOY — the merge as its approval, or a console approval
// after the sync (GIT-G6) — the record hangs off the job's status, reported once per transition by the
// job-status route. A DEPLOY can also end where no runner reports: failed by the stale-job sweep, or
// cancelled while no runner held it. Those two call settleGitHubDeploymentById, which moves the
// Deployment the job already has and creates none.
//
// WHICH COMMIT. In a git-managed project the sync is the only writer of the component tables
// (lib/management-mode/gate.ts), so the design an apply deploys is the design at `last_synced_sha`, read
// when the job reports. A Deployment is found again by the job id in its payload, never by the commit,
// so a sync that lands while the apply runs does not split one apply into two Deployments.
//
// ONE PER JOB. A status that finds no Deployment for its job creates it first — a job that was never
// reported PROCESSING still ends with one Deployment and its final status. A failed search creates
// nothing: a second Deployment for one apply is worse than a missing status, and the check on the merge
// commit still says what happened.
//
// NEVER THROWS, never blocks the callback: GitHub being down costs the record, not the apply.

import { eq } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { type Job, jobs } from "@/lib/db/schema";
import { type GitHubAppCredentials, loadAppCredentialsFor } from "@/lib/git/github-app/credentials";
import type { GitRepoRef } from "@/lib/git/provider/git-provider";
import { log } from "@/lib/observability/log";
import { type DeploymentHost, type DeploymentState, deploymentHostFor } from "./github-deployments-host";
import { type DeploymentTarget, loadDeploymentTarget } from "./store";

/** The statuses of a DEPLOY job the record follows. */
export type DeployJobStatus = "PROCESSING" | "SUCCESS" | "FAILED" | "CANCELLED";

/** The Deployment state each job status posts. */
export const DEPLOYMENT_STATE_FOR: Record<DeployJobStatus, DeploymentState> = {
	PROCESSING: "in_progress",
	SUCCESS: "success",
	FAILED: "failure",
	CANCELLED: "error",
};

/** The fixed description of each state: no text from the plan, the log or the repository. */
export const DEPLOYMENT_DESCRIPTION: Record<DeploymentState, string> = {
	in_progress: "Alethia is applying this design.",
	success: "Alethia applied this design.",
	failure: "Alethia's apply of this design failed. See the console.",
	error: "Alethia's apply of this design was cancelled.",
};

/** The description of the Deployment itself. */
export const DEPLOYMENT_CREATED_DESCRIPTION = "Apply by Alethia";

/** One path segment of an environment name: what a slug may hold, nothing GitHub would render. */
const NAME_PART = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * The GitHub environment name of an Alethia environment: `<project slug>/<environment name>`, so two
 * projects managed from one repository never share a GitHub environment. Null when either part holds
 * anything but slug characters.
 */
export function githubEnvironmentName(projectSlug: string, environmentName: string): string | null {
	if (!NAME_PART.test(projectSlug) || !NAME_PART.test(environmentName)) return null;
	return `${projectSlug}/${environmentName}`;
}

/** The fields of a job the record reads. */
export type DeploymentJobFields = Pick<Job, "id" | "job_type" | "project_id" | "environment_id" | "org_id">;

/** The collaborators of the record, replaceable in tests. */
export interface DeploymentRecordDeps {
	loadTarget: (orgId: string, projectId: string, environmentId: string) => Promise<DeploymentTarget | null>;
	loadApp: (registrationId: string | null) => Promise<GitHubAppCredentials | null>;
	host: (app: GitHubAppCredentials, repo: GitRepoRef) => Promise<DeploymentHost | null>;
}

/** The production collaborators. */
export const defaultDeploymentRecordDeps: DeploymentRecordDeps = {
	loadTarget: loadDeploymentTarget,
	loadApp: loadAppCredentialsFor,
	host: (app, repo) => deploymentHostFor(app, repo),
};

/** What one call came to, for the log and the tests. */
export type DeploymentRecordOutcome =
	| { kind: "ignored" }
	| { kind: "unavailable" }
	| { kind: "failed"; step: "find" | "create" | "status" }
	| { kind: "recorded"; deploymentId: string; state: DeploymentState; created: boolean };

/**
 * Records DEPLOY job `job`'s `status` as its GitHub Deployment's status, creating the Deployment when
 * the job has none yet. Any other job, and a project that is not git-managed and synced, is ignored.
 */
export async function recordGitHubDeployment(
	job: DeploymentJobFields,
	status: DeployJobStatus,
	deps: DeploymentRecordDeps = defaultDeploymentRecordDeps,
): Promise<DeploymentRecordOutcome> {
	try {
		return await record(job, status, deps, true);
	} catch (err) {
		log.warn("[git-deployments] recording a deployment failed", { err, jobId: job.id });
		return { kind: "unavailable" };
	}
}

/** The body of {@link recordGitHubDeployment}, which may throw. */
async function record(
	job: DeploymentJobFields,
	status: DeployJobStatus,
	deps: DeploymentRecordDeps,
	createIfMissing: boolean,
): Promise<DeploymentRecordOutcome> {
	if (job.job_type !== "DEPLOY" || !job.project_id || !job.environment_id || !job.org_id) return { kind: "ignored" };
	const target = await deps.loadTarget(job.org_id, job.project_id, job.environment_id);
	if (!target) return { kind: "ignored" };
	const environment = githubEnvironmentName(target.projectSlug, target.environmentName);
	if (environment === null) return { kind: "ignored" };
	const app = await deps.loadApp(target.registrationId);
	const host = app ? await deps.host(app, target.repo) : null;
	if (!host) return { kind: "unavailable" };

	const found = await host.findDeployment({ repo: target.repo, environment, jobId: job.id });
	if (!found.ok) {
		log.warn("[git-deployments] searching for the job's deployment failed", { reason: found.reason, jobId: job.id });
		return { kind: "failed", step: "find" };
	}
	let deploymentId = found.value;
	if (deploymentId === null && !createIfMissing) return { kind: "ignored" };
	const created = deploymentId === null;
	if (deploymentId === null) {
		const made = await host.createDeployment({
			repo: target.repo,
			sha: target.sha,
			environment,
			jobId: job.id,
			production: target.production,
			description: DEPLOYMENT_CREATED_DESCRIPTION,
		});
		if (!made.ok) {
			log.warn("[git-deployments] creating the deployment failed", { reason: made.reason, jobId: job.id });
			return { kind: "failed", step: "create" };
		}
		deploymentId = made.value;
	}
	const state = DEPLOYMENT_STATE_FOR[status];
	const posted = await host.setDeploymentStatus({
		repo: target.repo,
		deploymentId,
		state,
		description: DEPLOYMENT_DESCRIPTION[state],
	});
	if (!posted.ok) {
		log.warn("[git-deployments] posting the deployment status failed", { reason: posted.reason, jobId: job.id });
		return { kind: "failed", step: "status" };
	}
	return { kind: "recorded", deploymentId, state, created };
}

// ── a DEPLOY that ended off the status route ────────────────────────────────────────────────

/** Reads the fields the record needs of job `jobId`, or null when there is no such job. Service role. */
async function deploymentJobById(jobId: string): Promise<DeploymentJobFields | null> {
	const [row] = await getServiceDb()
		.select({
			id: jobs.id,
			job_type: jobs.job_type,
			project_id: jobs.project_id,
			environment_id: jobs.environment_id,
			org_id: jobs.org_id,
		})
		.from(jobs)
		.where(eq(jobs.id, jobId))
		.limit(1);
	return row ?? null;
}

/** The collaborators of {@link settleGitHubDeploymentById}, replaceable in tests. */
export interface DeploymentSettleDeps extends DeploymentRecordDeps {
	jobById: (jobId: string) => Promise<DeploymentJobFields | null>;
}

const defaultSettleDeps: DeploymentSettleDeps = { ...defaultDeploymentRecordDeps, jobById: deploymentJobById };

/**
 * Settles the GitHub Deployment of DEPLOY job `jobId`, which ended `status` WITHOUT reaching the
 * job-status route: failed by the stale-job sweep (lib/jobs/recovery.ts), or cancelled while no runner
 * held it (lib/jobs/cancel.ts). Only a Deployment the job already has is moved — one reported
 * `in_progress` before its runner died or before it was re-queued. A job that never reported
 * PROCESSING never started an apply, so nothing is created for it. Never throws.
 */
export async function settleGitHubDeploymentById(
	jobId: string,
	status: "FAILED" | "CANCELLED",
	deps: DeploymentSettleDeps = defaultSettleDeps,
): Promise<DeploymentRecordOutcome> {
	try {
		const job = await deps.jobById(jobId);
		if (!job) return { kind: "ignored" };
		return await record(job, status, deps, false);
	} catch (err) {
		log.warn("[git-deployments] settling a deployment off the status route failed", { err, jobId });
		return { kind: "unavailable" };
	}
}
