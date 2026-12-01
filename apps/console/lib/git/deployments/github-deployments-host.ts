// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The GitHub calls that record an apply as a GitHub Deployment (spec git-app-pr-loop.md §4.4, GIT-G12):
// find the Deployment one Alethia DEPLOY job already made, create it on the synced commit, and post its
// statuses (`in_progress`, then `success`, `failure` or `error`).
//
// The token is the loop's `deploy` token (lib/git/github-app/app-client.ts): `deployments: write` and
// `metadata: read` for ONE repository, minted per use and dropped, so this path cannot read or write the
// repository's contents. GitHub's Deployments API: https://docs.github.com/en/rest/deployments/deployments
// and https://docs.github.com/en/rest/deployments/statuses.
//
// Nothing from a plan, a log or the repository reaches GitHub here: the environment name is built from
// two slugs, the description is one of the fixed sentences in record.ts, and the payload carries only
// the job id that finds the Deployment again.

import { z } from "zod";
import { type FetchLike, githubRequest } from "@/lib/git/github-app/api";
import { isGitHubId, mintPullRequestLoopToken } from "@/lib/git/github-app/app-client";
import type { GitHubAppCredentials } from "@/lib/git/github-app/credentials";
import { type GitProviderResult, type GitRepoRef, gitFailure, gitOk } from "@/lib/git/provider/git-provider";
import { log } from "@/lib/observability/log";

/** The Deployment states this path posts (a subset of GitHub's). */
export type DeploymentState = "in_progress" | "success" | "failure" | "error";

/** Creating a Deployment for one DEPLOY job. */
export interface CreateDeploymentInput {
	repo: GitRepoRef;
	/** The commit deployed: the merge commit the project was last synced to. */
	sha: string;
	environment: string;
	jobId: string;
	production: boolean;
	description: string;
}

/** The calls the deployment record makes. */
export interface DeploymentHost {
	/** The id of the Deployment job `jobId` made in `environment`, or null when it made none (yet). */
	findDeployment(input: { repo: GitRepoRef; environment: string; jobId: string }): Promise<GitProviderResult<string | null>>;
	/** Creates the Deployment and answers its id. */
	createDeployment(input: CreateDeploymentInput): Promise<GitProviderResult<string>>;
	/** Posts one status on Deployment `deploymentId`. */
	setDeploymentStatus(input: {
		repo: GitRepoRef;
		deploymentId: string;
		state: DeploymentState;
		description: string;
	}): Promise<GitProviderResult<null>>;
}

/** The payload key a Deployment carries the Alethia job id under. */
export const DEPLOYMENT_JOB_KEY = "alethia_job_id";

/** How many of an environment's newest Deployments are searched for a job's. */
export const DEPLOYMENT_SEARCH_PAGE = 100;

/** A full commit id: the only `ref` this path ever sends. */
const COMMIT_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

const deploymentSchema = z.object({ id: z.number().int().positive(), payload: z.unknown() });
const deploymentListSchema = z.array(deploymentSchema);
const createdSchema = z.object({ id: z.number().int().positive() });

/** `owner/name` → the API path prefix of the repository, each part URL-encoded. */
function repoPath(repo: GitRepoRef): string {
	return `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
}

/** The job id a Deployment's payload names, or null. GitHub returns the payload as sent, an object. */
export function deploymentJobId(payload: unknown): string | null {
	if (typeof payload !== "object" || payload === null || !(DEPLOYMENT_JOB_KEY in payload)) return null;
	const value: unknown = Reflect.get(payload, DEPLOYMENT_JOB_KEY);
	return typeof value === "string" ? value : null;
}

/** The deployment host over a `deploy` loop token for one repository. */
export function githubDeploymentHost(apiBaseUrl: string, token: string, fetchImpl?: FetchLike): DeploymentHost {
	return {
		async findDeployment({ repo, environment, jobId }) {
			const query = new URLSearchParams({ environment, per_page: String(DEPLOYMENT_SEARCH_PAGE) });
			const res = await githubRequest({
				method: "GET",
				url: `${apiBaseUrl}/${repoPath(repo)}/deployments?${query.toString()}`,
				token,
				schema: deploymentListSchema,
				fetchImpl,
			});
			if (!res.ok) return res;
			const found = res.value.find((d) => deploymentJobId(d.payload) === jobId);
			return gitOk(found ? String(found.id) : null);
		},
		async createDeployment(input) {
			if (!COMMIT_SHA.test(input.sha)) return gitFailure("not_found", "the deployed commit is not a full commit id");
			const res = await githubRequest({
				method: "POST",
				url: `${apiBaseUrl}/${repoPath(input.repo)}/deployments`,
				token,
				body: {
					ref: input.sha,
					environment: input.environment,
					description: input.description,
					payload: { [DEPLOYMENT_JOB_KEY]: input.jobId },
					// The commit is already merged and the apply already decided: GitHub must neither merge
					// the default branch into it nor wait on its commit statuses.
					auto_merge: false,
					required_contexts: [],
					production_environment: input.production,
					transient_environment: false,
				},
				schema: createdSchema,
				fetchImpl,
			});
			if (!res.ok) return res;
			return gitOk(String(res.value.id));
		},
		async setDeploymentStatus({ repo, deploymentId, state, description }) {
			if (!isGitHubId(deploymentId)) return gitFailure("not_found", "the deployment id is not a GitHub id");
			const res = await githubRequest({
				method: "POST",
				url: `${apiBaseUrl}/${repoPath(repo)}/deployments/${deploymentId}/statuses`,
				token,
				// A successful apply marks the environment's earlier Deployments inactive (GitHub's default
				// for `success`, stated so it does not depend on the default).
				body: { state, description, ...(state === "success" ? { auto_inactive: true } : {}) },
				schema: createdSchema,
				fetchImpl,
			});
			if (!res.ok) return res;
			return gitOk(null);
		},
	};
}

/** A deployment host minted for `repo`, or null (and logged) when the mint was refused. */
export async function deploymentHostFor(
	app: GitHubAppCredentials,
	repo: GitRepoRef,
	fetchImpl?: FetchLike,
): Promise<DeploymentHost | null> {
	const minted = await mintPullRequestLoopToken(
		app,
		{ installationId: repo.installationId, repositoryId: repo.repositoryId, access: "deploy" },
		fetchImpl,
	);
	if (!minted.ok) {
		log.warn("[git-deployments] minting a deploy token failed", { reason: minted.reason, repository: repo.repositoryId });
		return null;
	}
	return githubDeploymentHost(app.apiBaseUrl, minted.value.token, fetchImpl);
}
