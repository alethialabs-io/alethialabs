// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The PROPOSAL pull request: the one that adds a project's `alethia.yaml` to its repository (spec
// git-app-pr-loop.md §4.3, §4.4, GIT-G5). It is how a project moves from UI-managed to git-managed:
// the file is rendered from the stored design, committed to `alethia/proposal-<project>` and opened as
// a pull request into the design branch. The mode flips only when that pull request merges and the
// first sync plans no change — that flip belongs to management mode (GIT-G7, lib/management-mode/**),
// which consumes this.
//
//   request (app/server/actions/git/pr-loop.ts, as a person with `edit` on the project)
//     → the target (repository, branch, path) is recorded on the project, still UI-managed
//     → a DESIGN_FILE `render` job of every environment, keyed `git-proposal:<project>:<nonce>`
//   the job ends (job-status route)
//     → the rendered file is committed and the pull request opened, as the App, with a token for that
//       one repository; the pull request row is recorded as kind `proposal`.
//
// The file is the CLI's export (packages/core/designfile via the runner), whose allow-list is what
// keeps secrets, credential references and status out of a committed file. Nothing here renders it.

import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb, withActorScope } from "@/lib/db";
import { gitInstallationRepos, gitInstallations, jobs, projects } from "@/lib/db/schema";
import { signedJob } from "@/lib/db/signed-job";
import type { FetchLike } from "@/lib/git/github-app/api";
import { mintPullRequestLoopToken } from "@/lib/git/github-app/app-client";
import { type GitHubAppCredentials, loadAppCredentialsFor } from "@/lib/git/github-app/credentials";
import type { GitRepoRef } from "@/lib/git/provider/git-provider";
import { buildDesignFileSnapshot } from "@/lib/jobs/design-file-snapshot";
import { log } from "@/lib/observability/log";
import { newTraceparent } from "@/lib/observability/trace";
import { notifyScaler } from "@/lib/scaler";
import { githubProposeHost, type ProposalHost } from "./github-host";
import { parseProposalJobKey, proposalJobKey } from "./job-keys";
import { upsertPullRequest } from "./store";

/** A git ref name the loop accepts: plain segments, no `..`, no leading or trailing `/` or `-`. */
const branchSchema = z
	.string()
	.min(1)
	.max(200)
	.regex(/^[A-Za-z0-9._/-]+$/)
	.refine((b) => !b.includes("..") && !b.startsWith("/") && !b.endsWith("/") && !b.startsWith("-") && !b.includes("//"), {
		message: "not a plain branch name",
	});

/** A repository-relative path of a YAML file: plain segments only. */
const designPathSchema = z
	.string()
	.min(1)
	.max(300)
	.regex(/^[A-Za-z0-9._/-]+\.ya?ml$/)
	.refine((p) => p.split("/").every((s) => s !== "" && s !== "." && s !== ".."), { message: "not a plain path" });

/** Where a project's design file is to live: a repository the project's org's installation holds. */
export const designTargetSchema = z.object({
	repoRowId: z.string().uuid(),
	branch: branchSchema,
	path: designPathSchema,
});

/** A parsed design target. */
export type DesignTarget = z.infer<typeof designTargetSchema>;

/** Why a proposal was not started. */
export type ProposalRefusal = "not_ui_managed" | "repository_not_available" | "not_found";

/** The branch a project's proposal is committed to. */
export function proposalBranch(projectId: string): string {
	return `alethia/proposal-${projectId.slice(0, 8)}`;
}

/**
 * Records `target` on UI-managed project `projectId` and queues the render job of the proposal, as
 * `actor` (who the caller has authorized for `edit`). The repository must be a live repository of an
 * ACTIVE installation bound to the actor's org; anything else is refused by name.
 */
export async function startProposal(
	actor: Actor,
	projectId: string,
	target: DesignTarget,
	now: number = Date.now(),
): Promise<{ ok: true; jobId: string } | { ok: false; reason: ProposalRefusal }> {
	const recorded = await withActorScope(actor, async (tx): Promise<ProposalRefusal | null> => {
		const [repo] = await tx
			.select({ id: gitInstallationRepos.id })
			.from(gitInstallationRepos)
			.innerJoin(gitInstallations, eq(gitInstallations.id, gitInstallationRepos.git_installation_id))
			.where(
				and(
					eq(gitInstallationRepos.id, target.repoRowId),
					isNull(gitInstallationRepos.removed_at),
					eq(gitInstallations.status, "active"),
					eq(gitInstallations.org_id, actor.orgId),
				),
			)
			.limit(1);
		if (!repo) return "repository_not_available";
		const updated = await tx
			.update(projects)
			.set({ design_repo_id: repo.id, design_branch: target.branch, design_path: target.path, updated_at: new Date() })
			.where(and(eq(projects.id, projectId), eq(projects.org_id, actor.orgId), eq(projects.management_mode, "ui")))
			.returning({ id: projects.id });
		return updated.length === 1 ? null : "not_ui_managed";
	});
	if (recorded) return { ok: false, reason: recorded };

	const snapshot = await buildDesignFileSnapshot(actor, projectId, { mode: "render", all: true });
	if (!snapshot) return { ok: false, reason: "not_found" };
	const [job] = await withActorScope(actor, (tx) =>
		tx
			.insert(jobs)
			.values(
				signedJob({
					user_id: actor.userId,
					org_id: actor.orgId,
					project_id: projectId,
					job_type: "DESIGN_FILE",
					initiated_by: "user",
					status: "QUEUED",
					config_snapshot: { ...snapshot },
					idempotency_key: proposalJobKey(projectId, now),
					traceparent: newTraceparent(),
				}),
			)
			.returning({ id: jobs.id }),
	);
	notifyScaler();
	return { ok: true, jobId: job.id };
}

/** A render result, as the DESIGN_FILE job posts it in `execution_metadata.design_file_result`. */
const renderResultSchema = z.object({
	mode: z.literal("render"),
	project: z.string(),
	file: z.string().min(1),
});

/** What the proposal's end needs about the project and where its file goes. */
interface ProposalTarget {
	projectId: string;
	projectName: string;
	branch: string;
	path: string;
	repoRowId: string;
	repo: GitRepoRef;
	registrationId: string | null;
}

/**
 * The recorded target of UI-managed project `projectId`, when it names a live repository of an active
 * installation bound to the project's own org; null otherwise. Service role: this runs from the
 * job-status route, and the org match is in the query.
 */
async function readProposalTarget(projectId: string): Promise<ProposalTarget | null> {
	const [row] = await getServiceDb()
		.select({
			projectName: projects.project_name,
			branch: projects.design_branch,
			path: projects.design_path,
			repoRowId: gitInstallationRepos.id,
			fullName: gitInstallationRepos.full_name,
			providerRepoId: gitInstallationRepos.provider_repo_id,
			installationId: gitInstallations.installation_id,
			registrationId: gitInstallations.registration_id,
		})
		.from(projects)
		.innerJoin(gitInstallationRepos, eq(gitInstallationRepos.id, projects.design_repo_id))
		.innerJoin(gitInstallations, eq(gitInstallations.id, gitInstallationRepos.git_installation_id))
		.where(
			and(
				eq(projects.id, projectId),
				eq(projects.management_mode, "ui"),
				eq(gitInstallations.org_id, projects.org_id),
				eq(gitInstallations.status, "active"),
				isNull(gitInstallationRepos.removed_at),
			),
		)
		.limit(1);
	if (!row || row.branch === null || row.path === null) return null;
	const [owner, name] = row.fullName.split("/");
	return {
		projectId,
		projectName: row.projectName,
		branch: row.branch,
		path: row.path,
		repoRowId: row.repoRowId,
		repo: { installationId: row.installationId, repositoryId: row.providerRepoId, owner: owner ?? "", name: name ?? "" },
		registrationId: row.registrationId,
	};
}

/** A `propose` host for `repo`, or null (and logged) when no token could be minted. */
async function proposeHostFor(app: GitHubAppCredentials, repo: GitRepoRef, fetchImpl?: FetchLike): Promise<ProposalHost | null> {
	const minted = await mintPullRequestLoopToken(
		app,
		{ installationId: repo.installationId, repositoryId: repo.repositoryId, access: "propose" },
		fetchImpl,
	);
	if (!minted.ok) {
		log.warn("[pr-loop] minting a proposal token failed", { reason: minted.reason, repository: repo.repositoryId });
		return null;
	}
	return githubProposeHost(app.apiBaseUrl, minted.value.token, fetchImpl);
}

/** The collaborators of {@link advanceAfterProposalRender}, replaceable in tests. */
export interface ProposalDeps {
	readProposalTarget: typeof readProposalTarget;
	loadApp: (registrationId: string | null) => Promise<GitHubAppCredentials | null>;
	host: (app: GitHubAppCredentials, repo: GitRepoRef) => Promise<ProposalHost | null>;
	upsertPullRequest: typeof upsertPullRequest;
}

const defaultProposalDeps: ProposalDeps = {
	readProposalTarget,
	loadApp: loadAppCredentialsFor,
	host: (app, repo) => proposeHostFor(app, repo),
	upsertPullRequest,
};

/** The fields of an ended job the proposal reads. */
interface ProposalJobFields {
	job_type: string;
	idempotency_key: string | null;
	execution_metadata: unknown;
}

/**
 * Opens the proposal pull request after its render job SUCCEEDED: commits the rendered file to the
 * proposal branch (refusing to overwrite a design file the base already has) and opens, or updates,
 * the pull request into the design branch. A job that is not a proposal render, a failed render, or a
 * project that is no longer UI-managed with a live target changes nothing. Returns the pull request
 * number when one was opened or updated.
 */
export async function advanceAfterProposalRender(
	job: ProposalJobFields,
	status: "SUCCESS" | "FAILED" | "CANCELLED",
	deps: ProposalDeps = defaultProposalDeps,
): Promise<number | null> {
	if (job.job_type !== "DESIGN_FILE" || status !== "SUCCESS") return null;
	const projectId = parseProposalJobKey(job.idempotency_key);
	if (!projectId) return null;
	const meta = job.execution_metadata;
	const rendered =
		typeof meta === "object" && meta !== null && "design_file_result" in meta
			? renderResultSchema.safeParse(meta.design_file_result)
			: null;
	if (!rendered?.success) return null;
	const target = await deps.readProposalTarget(projectId);
	if (!target) return null;
	const app = await deps.loadApp(target.registrationId);
	if (!app) return null;
	const host = await deps.host(app, target.repo);
	if (!host) return null;
	const headBranch = proposalBranch(projectId);
	const opened = await host.openChangeRequest({
		repo: target.repo,
		baseBranch: target.branch,
		headBranch,
		title: `Manage ${target.projectName} from ${target.path}`,
		body: [
			`This pull request adds \`${target.path}\`, the design of this project as Alethia holds it today.`,
			"",
			"When it merges and the first sync plans no change, the project is managed from this file: changes to it are planned on each pull request, and the console opens pull requests for edits made there.",
		].join("\n"),
		commitMessage: `chore(alethia): add ${target.path}`,
		files: [{ path: target.path, content: rendered.data.file, expectedBlobSha: null }],
	});
	if (!opened.ok) {
		log.warn("[pr-loop] opening the proposal pull request failed", { reason: opened.reason, projectId });
		return null;
	}
	await deps.upsertPullRequest({
		repoRowId: target.repoRowId,
		number: opened.value.number,
		headSha: opened.value.headSha,
		headRef: headBranch,
		baseRef: target.branch,
		state: "open",
		isFork: false,
		authorId: null,
		authorLogin: null,
		mergedById: null,
		mergedByLogin: null,
		mergeCommitSha: null,
		mergedAt: null,
	});
	return opened.value.number;
}
