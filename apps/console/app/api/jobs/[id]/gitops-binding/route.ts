// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The runner registers an environment's GitOps credential binding here during a DEPLOY (#9423). The
// binding is what lets the in-cluster `git-repo-token` refresher keep the ArgoCD repository Secrets
// fresh after the one-hour installation token the deploy wrote expires.
//
// Two calls, one upsert per environment:
//   1. `{ repos }` — before the deploy stage, so the refresher can be rendered with the binding's id,
//      audience and ServiceAccount. Answers `{ binding_id, audience, service_account, namespace }`.
//   2. `{ repos, issuer, jwks }` — after the stage, with the cluster's ServiceAccount issuer and PUBLIC
//      keys as the deploy read them (`kubectl get --raw`). The token route verifies against these.
// A call without issuer and keys never clears the ones already recorded, so a re-deploy's first call
// cannot lock out a refresher that is already running.
//
// Who may call: only the runner that owns the job, only for a DEPLOY job that is running, and only
// for repos the job references and that resolve to github.com — the refresher mints GitHub App tokens
// only (ruling B, 2026-12-16). Every write is on the service role; the bind-org trigger refuses a
// row whose environment is in another org.

import { and, eq, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getServiceDb } from "@/lib/db";
import {
	GITOPS_BINDING_MAX_REPOS,
	gitopsCredentialBindings,
	jobs,
	projectAddons,
	projectRepositories,
} from "@/lib/db/schema";
import { configuredGitProviderHosts } from "@/lib/git/configured-hosts";
import { repoHostForLog, resolveGitProvider } from "@/lib/git/provider-host";
import {
	GITOPS_REFRESHER_NAMESPACE,
	gitopsAudience,
	refresherServiceAccount,
	refresherSubject,
} from "@/lib/gitops/credential-binding";
import { gitopsJwksSchema } from "@/lib/gitops/sa-jwt";
import { snapshotAppsRepo, snapshotGitChartRepos } from "@/lib/jobs/referenced-repos";
import { log } from "@/lib/observability/log";
import { verifyRunnerToken } from "@/lib/runners/auth";

/** The job statuses a runner may register a binding under: the deploy is in flight. */
const RUNNING_STATUSES: ReadonlySet<string> = new Set(["CLAIMED", "PROCESSING"]);

/** The request body: the repos, and — on the second call — the issuer and its public keys. */
const gitopsBindingBodySchema = z
	.object({
		repos: z.array(z.string().trim().min(1).max(2048)).min(1).max(GITOPS_BINDING_MAX_REPOS),
		issuer: z
			.string()
			.trim()
			.max(2048)
			.refine((value) => /^https:\/\/[^\s/]+/i.test(value), { message: "the issuer must be an https URL" })
			.optional(),
		jwks: gitopsJwksSchema.optional(),
	})
	.refine((body) => (body.issuer === undefined) === (body.jwks === undefined), {
		message: "issuer and jwks are sent together",
	});

/** A JSON error answer with a machine-readable `code`. */
function refuse(status: number, code: string, error: string): NextResponse {
	return NextResponse.json({ error, code }, { status });
}

/**
 * Registers (or updates) the GitOps credential binding of the job's environment and answers the names
 * the refresher is rendered with. See the file header for the two calls and who may make them.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { runnerId, error: authError } = await verifyRunnerToken(req);
	if (authError) return authError;
	const { id: jobId } = await params;

	let raw: unknown;
	try {
		raw = await req.json();
	} catch {
		return refuse(400, "invalid_request", "The body is not JSON.");
	}
	const parsed = gitopsBindingBodySchema.safeParse(raw);
	if (!parsed.success) {
		return refuse(400, "invalid_request", "The body is not a GitOps binding registration.");
	}
	const body = parsed.data;

	try {
		const db = getServiceDb();
		const [job] = await db
			.select({
				org_id: jobs.org_id,
				job_type: jobs.job_type,
				status: jobs.status,
				project_id: jobs.project_id,
				environment_id: jobs.environment_id,
				runner_id: jobs.runner_id,
				config_snapshot: jobs.config_snapshot,
			})
			.from(jobs)
			.where(eq(jobs.id, jobId))
			.limit(1);
		if (!job) return refuse(404, "job_not_found", "Job not found.");
		if (job.runner_id !== runnerId) return refuse(403, "runner_not_owner", "Runner does not own this job.");
		if (job.job_type !== "DEPLOY") {
			return refuse(409, "not_a_deploy_job", "Only a DEPLOY job registers a GitOps credential binding.");
		}
		if (!RUNNING_STATUSES.has(job.status)) {
			return refuse(409, "job_not_running", "The job is not running.");
		}
		if (!job.org_id || !job.project_id || !job.environment_id) {
			return refuse(409, "job_not_scoped", "The job has no organization, project or environment.");
		}

		const audience = gitopsAudience();
		if (audience === null) {
			return refuse(
				409,
				"console_url_unset",
				"This console has no public URL (NEXT_PUBLIC_APP_URL), so no refresher can reach it.",
			);
		}

		// The repos this job references for GitOps: the apps repo (as frozen and as the environment holds
		// it now) and each git chart repo (as frozen and as the add-on rows hold them now).
		const [repoRow] = await db
			.select({ apps_destination_repo: projectRepositories.apps_destination_repo })
			.from(projectRepositories)
			.where(
				and(
					eq(projectRepositories.project_id, job.project_id),
					eq(projectRepositories.environment_id, job.environment_id),
				),
			)
			.limit(1);
		const chartRows = await db
			.select({ chart_repo: projectAddons.chart_repo })
			.from(projectAddons)
			.where(
				and(
					eq(projectAddons.project_id, job.project_id),
					eq(projectAddons.environment_id, job.environment_id),
				),
			);
		const referenced = new Set(
			[
				repoRow?.apps_destination_repo,
				snapshotAppsRepo(job.config_snapshot),
				...snapshotGitChartRepos(job.config_snapshot),
				...chartRows.map((r) => r.chart_repo),
			].filter((r): r is string => typeof r === "string" && r.length > 0),
		);

		const repos = [...new Set(body.repos)];
		const hosts = configuredGitProviderHosts();
		for (const repo of repos) {
			if (!referenced.has(repo)) {
				log.warn("gitops-binding: refused a repo the job does not reference", {
					job_id: jobId,
					repo_host: repoHostForLog(repo),
				});
				return refuse(403, "git_repo_not_authorized", "A repository is not one this job references.");
			}
			const resolved = resolveGitProvider(repo, hosts);
			if (!resolved.ok || resolved.provider !== "github") {
				return refuse(
					422,
					"provider_not_supported",
					"Only github.com repositories read through the Alethia GitHub App are refreshed in-cluster.",
				);
			}
		}

		const subject = refresherSubject(job.environment_id);
		const keys = body.issuer !== undefined && body.jwks !== undefined
			? { issuer: body.issuer, jwks: body.jwks, jwks_fetched_at: sql`now()` }
			: {};
		const [row] = await db
			.insert(gitopsCredentialBindings)
			.values({
				environment_id: job.environment_id,
				org_id: job.org_id,
				subject,
				audience,
				repos,
				...keys,
			})
			.onConflictDoUpdate({
				target: gitopsCredentialBindings.environment_id,
				set: { org_id: job.org_id, subject, audience, repos, updated_at: sql`now()`, ...keys },
			})
			.returning({ id: gitopsCredentialBindings.id });

		log.info("gitops-binding: registered", {
			job_id: jobId,
			environment_id: job.environment_id,
			binding_id: row.id,
			repos: repos.length,
			keys_recorded: body.jwks !== undefined,
		});
		return NextResponse.json({
			binding_id: row.id,
			audience,
			service_account: refresherServiceAccount(job.environment_id),
			namespace: GITOPS_REFRESHER_NAMESPACE,
		});
	} catch (err: unknown) {
		log.error("gitops-binding: registration failed", { job_id: jobId, err });
		return refuse(500, "internal_error", "Internal Server Error");
	}
}
