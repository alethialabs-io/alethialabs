// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What one `git_pr_plans` row asks to be planned (spec git-app-pr-loop.md §4.4, GIT-G5): the project
// and environment, and that environment's candidate design from the design plan of the pull request
// head the row is for.
//
// READ AS THE ACTOR. Every read here runs under the actor's org scope (`withActorScope`), so a row,
// a pull request or a design-file job of another org is not found — the same answer as a row that
// does not exist. The caller then authorizes `plan` on the project this resolves to; nothing here
// decides who may plan.
//
// THE CANDIDATE COMES FROM THE SERVER, NEVER FROM THE CALLER. The design plan is the result the
// DESIGN_FILE job of that pull request head posted, found by its job key (job-keys.ts). A caller can
// name a row; it cannot hand in a design.

import { and, eq } from "drizzle-orm";
import type { Actor } from "@/lib/authz/types";
import { withActorScope } from "@/lib/db";
import { gitPrPlans, gitPullRequests, jobs, projectEnvironments } from "@/lib/db/schema";
import {
	type CandidateRefusal,
	candidateForEnvironment,
	type EnvironmentCandidate,
	readDesignFilePlanResult,
} from "./candidate";
import { designFileJobKey } from "./job-keys";

/**
 * Why a row is not planned, beyond what its candidate says: the design plan of its head is not there
 * (the DESIGN_FILE job has not succeeded, or posted no plan), or the pull request has moved past the
 * head the row is for.
 */
export type PullRequestPlanRefusal = CandidateRefusal | "no_design_plan" | "superseded";

/** A `git_pr_plans` row, resolved to what a PLAN job of it needs. */
export interface PullRequestPlanTarget {
	readonly prPlanId: string;
	readonly pullRequestId: string;
	readonly projectId: string;
	readonly environmentId: string;
	readonly headSha: string;
	/** The environment's candidate design, or why it is not planned. */
	readonly candidate:
		| Extract<EnvironmentCandidate, { ok: true }>
		| { readonly ok: false; readonly reason: PullRequestPlanRefusal };
}

/**
 * Resolves `git_pr_plans` row `prPlanId` as `actor`, or null when no such row is visible in the actor's
 * org. A row whose pull request has moved to another head, or whose head has no design plan, resolves
 * with a refusal rather than a candidate.
 */
export async function readPullRequestPlanTarget(actor: Actor, prPlanId: string): Promise<PullRequestPlanTarget | null> {
	return withActorScope(actor, async (tx) => {
		const [row] = await tx
			.select({
				id: gitPrPlans.id,
				pullRequestId: gitPrPlans.pull_request_id,
				environmentId: gitPrPlans.environment_id,
				headSha: gitPrPlans.head_sha,
				status: gitPrPlans.status,
				prHeadSha: gitPullRequests.head_sha,
				projectId: projectEnvironments.project_id,
			})
			.from(gitPrPlans)
			.innerJoin(gitPullRequests, eq(gitPullRequests.id, gitPrPlans.pull_request_id))
			.innerJoin(projectEnvironments, eq(projectEnvironments.id, gitPrPlans.environment_id))
			.where(eq(gitPrPlans.id, prPlanId))
			.limit(1);
		if (!row) return null;
		const base = {
			prPlanId: row.id,
			pullRequestId: row.pullRequestId,
			projectId: row.projectId,
			environmentId: row.environmentId,
			headSha: row.headSha,
		};
		if (row.status === "superseded" || row.prHeadSha !== row.headSha) {
			return { ...base, candidate: { ok: false, reason: "superseded" } };
		}
		const [designJob] = await tx
			.select({ executionMetadata: jobs.execution_metadata })
			.from(jobs)
			.where(
				and(
					eq(jobs.project_id, row.projectId),
					eq(jobs.job_type, "DESIGN_FILE"),
					eq(jobs.status, "SUCCESS"),
					eq(jobs.idempotency_key, designFileJobKey(row.pullRequestId, row.headSha)),
				),
			)
			.limit(1);
		const result = designJob ? readDesignFilePlanResult(designJob.executionMetadata) : null;
		if (!result) return { ...base, candidate: { ok: false, reason: "no_design_plan" } };
		const candidate = candidateForEnvironment(result, row.environmentId);
		return { ...base, candidate };
	});
}
