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
//      keys as the deploy read them (`kubectl get --raw`). For a managed cloud's issuer the keys it
//      publishes are read here and recorded beside them (#9434). The token route verifies against these.
// A call without issuer and keys never clears the ones already recorded, so a re-deploy's first call
// cannot lock out a refresher that is already running. The second call's repos are the ones the deploy
// actually wired — a subset of the first call's — so the binding names no repo without a Secret (#9446).
//
// `DELETE` removes the environment's binding (#9446). The runner calls it after a deploy that wired no
// refresher and so removed the one an earlier deploy left in the cluster: with the row gone, the token
// route mints nothing more for that ServiceAccount. Deleting an absent binding answers 200.
//
// Who may call: only the runner that owns the job, only for a DEPLOY job that is running, and only
// for repos the job references and that resolve to github.com (read through the GitHub App, ruling B,
// 2026-12-16), or to GitLab or Bitbucket under one of the org's active bot credentials (#9434). A
// GitLab or Bitbucket repo no bot credential covers is refused: the only other token for it is a
// person's, which is never renewed in a cluster. Every write is on the service role; the bind-org
// trigger refuses a row whose environment is in another org.

import { type SQL, and, eq, sql } from "drizzle-orm";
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
import { botCredentialCovers } from "@/lib/git/bot-token/mint";
import { configuredGitProviderHosts } from "@/lib/git/configured-hosts";
import { repoHostForLog, resolveGitProvider } from "@/lib/git/provider-host";
import {
	GITOPS_REFRESHER_NAMESPACE,
	gitopsAudience,
	refresherServiceAccount,
	refresherSubject,
} from "@/lib/gitops/credential-binding";
import { gitopsJwksSchema, issuerAllowsDiscovery, readIssuerJwks } from "@/lib/gitops/sa-jwt";
import { snapshotAppsRepo, snapshotGitChartRepos } from "@/lib/jobs/referenced-repos";
import { log } from "@/lib/observability/log";
import { verifyRunnerToken } from "@/lib/runners/auth";
import type { GitopsBindingKeySet } from "@/types/jsonb.types";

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

/** The job fields both handlers read. */
interface BindingJob {
	org_id: string;
	project_id: string;
	environment_id: string;
	config_snapshot: Record<string, unknown>;
}

/**
 * Loads the job and checks the runner may act on its environment's binding: it owns the job, the job is
 * a running DEPLOY, and it is scoped to an organization, project and environment. Answers the job, or
 * the refusal to return.
 */
async function loadBindingJob(
	jobId: string,
	runnerId: string,
): Promise<{ ok: true; job: BindingJob } | { ok: false; refusal: NextResponse }> {
	const [job] = await getServiceDb()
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
	if (!job) return { ok: false, refusal: refuse(404, "job_not_found", "Job not found.") };
	if (job.runner_id !== runnerId) return { ok: false, refusal: refuse(403, "runner_not_owner", "Runner does not own this job.") };
	if (job.job_type !== "DEPLOY") {
		return { ok: false, refusal: refuse(409, "not_a_deploy_job", "Only a DEPLOY job registers a GitOps credential binding.") };
	}
	if (!RUNNING_STATUSES.has(job.status)) {
		return { ok: false, refusal: refuse(409, "job_not_running", "The job is not running.") };
	}
	if (!job.org_id || !job.project_id || !job.environment_id) {
		return { ok: false, refusal: refuse(409, "job_not_scoped", "The job has no organization, project or environment.") };
	}
	return {
		ok: true,
		job: {
			org_id: job.org_id,
			project_id: job.project_id,
			environment_id: job.environment_id,
			config_snapshot: job.config_snapshot,
		},
	};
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
		const loaded = await loadBindingJob(jobId, runnerId);
		if (!loaded.ok) return loaded.refusal;
		const { job } = loaded;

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
			if (!resolved.ok) {
				return refuse(
					422,
					"provider_not_supported",
					"Only GitHub, GitLab and Bitbucket repositories are refreshed in-cluster.",
				);
			}
			if (resolved.provider !== "github" && !(await botCredentialCovers(job.org_id, repo))) {
				return refuse(
					422,
					"bot_not_connected",
					"A GitLab or Bitbucket repository is refreshed in-cluster only under one of the organization's bot credentials, and none covers this one.",
				);
			}
		}

		const subject = refresherSubject(job.environment_id);
		let keys: { issuer?: string; jwks?: GitopsBindingKeySet; jwks_fetched_at?: SQL } = {};
		let issuerKeys: "merged" | "unavailable" | "not_managed" | null = null;
		let issuerKeysReason: string | undefined;
		if (body.issuer !== undefined && body.jwks !== undefined) {
			// A managed issuer's published keys are recorded beside the ones the deploy read from inside
			// the cluster, as a separate set (GitopsBindingKeySet): a managed API server need not publish
			// the key ids the issuer signs with, and a token must not depend on a re-read from the console
			// to verify (#9434). Kept apart so a later re-read replaces only the issuer's set (#10045).
			const jwks: GitopsBindingKeySet = { keys: body.jwks.keys };
			if (issuerAllowsDiscovery(body.issuer)) {
				const published = await readIssuerJwks(body.issuer);
				issuerKeys = published.ok ? "merged" : "unavailable";
				if (published.ok) jwks.issuer_keys = published.jwks.keys;
				else issuerKeysReason = published.reason;
			} else {
				issuerKeys = "not_managed";
			}
			keys = { issuer: body.issuer, jwks, jwks_fetched_at: sql`now()` };
		}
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
			issuer_keys: issuerKeys,
			issuer_keys_reason: issuerKeysReason,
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

/**
 * Deletes the GitOps credential binding of the job's environment, after the deploy removed its
 * refresher (#9446). Same callers as POST: the runner that owns a running DEPLOY job. Answers
 * `{ deleted }`; an absent binding is `deleted: false`, not an error.
 */
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { runnerId, error: authError } = await verifyRunnerToken(req);
	if (authError) return authError;
	const { id: jobId } = await params;

	try {
		const loaded = await loadBindingJob(jobId, runnerId);
		if (!loaded.ok) return loaded.refusal;
		const { job } = loaded;
		const removed = await getServiceDb()
			.delete(gitopsCredentialBindings)
			.where(
				and(
					eq(gitopsCredentialBindings.environment_id, job.environment_id),
					eq(gitopsCredentialBindings.org_id, job.org_id),
				),
			)
			.returning({ id: gitopsCredentialBindings.id });
		log.info("gitops-binding: deleted", {
			job_id: jobId,
			environment_id: job.environment_id,
			deleted: removed.length > 0,
		});
		return NextResponse.json({ deleted: removed.length > 0 });
	} catch (err: unknown) {
		log.error("gitops-binding: delete failed", { job_id: jobId, err });
		return refuse(500, "internal_error", "Internal Server Error");
	}
}
