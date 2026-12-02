// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Keeping the one plan-summary comment on a pull request current (spec git-app-pr-loop.md §4.4 layer 2,
// GIT-G11).
//
// The loop calls {@link updatePlanComment} once the candidate PLANs of a pull request head have all
// answered — from ONE place, `refreshCheck` in lib/git/pr-loop/advance.ts, after the check completes.
// It renders the per-environment summary and the cost each plan's Infracost estimate states, and posts
// it as the pull request's one comment, edited in place on every later head: three pushes, one comment.
//
// It never acts for a fork, a closed pull request or an inactive installation (the loop's `liveHead`
// refuses those before calling, and this checks again), and it never throws: the comment is layer 2,
// and a GitHub hiccup here must not undo the check or fail a runner's callback.

import type { FetchLike } from "@/lib/git/github-app/api";
import { mintPullRequestLoopToken } from "@/lib/git/github-app/app-client";
import { type GitHubAppCredentials, loadAppCredentialsFor } from "@/lib/git/github-app/credentials";
import type { GitRepoRef } from "@/lib/git/provider/git-provider";
import type { LoopContext } from "@/lib/git/pr-loop/store";
import type { CheckEnvironmentLine } from "@/lib/git/pr-loop/summary";
import { log } from "@/lib/observability/log";
import { planCostFromBreakdown } from "./cost";
import { githubCommentHost, type PlanCommentHost } from "./github-comment-host";
import { type PlanCommentInput, type PlanCommentRow, renderPlanComment } from "./render";
import { type LockedCommentStore, planCostBreakdowns, withCommentLock } from "./store";

/** The key of the plan-summary comment: what its hidden marker is built from. */
export const PLAN_COMMENT_KEY = "plan-summary";

/** One environment of the head: its plan row and the line the check shows for it. */
export interface PlanCommentLine {
	prPlanId: string;
	line: CheckEnvironmentLine;
}

/** The collaborators of {@link updatePlanComment}, replaceable in tests. */
export interface PlanCommentDeps {
	loadApp: (registrationId: string | null) => Promise<GitHubAppCredentials | null>;
	host: (app: GitHubAppCredentials, repo: GitRepoRef) => Promise<PlanCommentHost | null>;
	planCostBreakdowns: typeof planCostBreakdowns;
	withCommentLock: <T>(pullRequestId: string, fn: (store: LockedCommentStore) => Promise<T>) => Promise<T>;
}

/** A comment host over a `comment` loop token for `repo` alone, or null when none could be minted. */
export async function commentHostFor(
	app: GitHubAppCredentials,
	repo: GitRepoRef,
	fetchImpl?: FetchLike,
): Promise<PlanCommentHost | null> {
	const minted = await mintPullRequestLoopToken(
		app,
		{ installationId: repo.installationId, repositoryId: repo.repositoryId, access: "comment" },
		fetchImpl,
	);
	if (!minted.ok) {
		log.warn("[pr-comment] minting a comment token failed", { reason: minted.reason, repository: repo.repositoryId });
		return null;
	}
	return githubCommentHost(app.apiBaseUrl, minted.value.token, app.slug, fetchImpl);
}

/** The production collaborators. */
const defaultDeps: PlanCommentDeps = {
	loadApp: loadAppCredentialsFor,
	host: (app, repo) => commentHostFor(app, repo),
	planCostBreakdowns,
	withCommentLock,
};

/**
 * The comment's allow-listed input: each line as the check shows it, with the cost its plan's estimate
 * states — only for an environment that planned — and the names of the changed environments the
 * project's `pr_plan_environments` setting does not plan on a pull request (#8483).
 */
export function planCommentInput(
	headSha: string,
	lines: readonly PlanCommentLine[],
	breakdowns: ReadonlyMap<string, unknown>,
	skipped: readonly string[] = [],
): PlanCommentInput {
	const environments = lines.map(({ prPlanId, line }): PlanCommentRow => {
		const cost = line.state === "planned" ? planCostFromBreakdown(breakdowns.get(prPlanId)) : null;
		return {
			name: line.name,
			state: line.state,
			...(line.reason ? { reason: line.reason } : {}),
			...(line.failure ? { failure: line.failure } : {}),
			...(line.verdict ? { verdict: line.verdict } : {}),
			...(line.digest ? { digest: line.digest } : {}),
			...(cost ? { cost } : {}),
		};
	});
	return { head_sha: headSha, environments, ...(skipped.length > 0 ? { skipped_environments: [...skipped] } : {}) };
}

/**
 * Posts or edits the plan-summary comment of the pull request in `ctx` for its head, from the check's
 * `lines` and the environments `skipped` by the project's setting. Does nothing for a pull request the
 * loop does not act on; logs and returns on any failure.
 */
export async function updatePlanComment(
	ctx: LoopContext,
	lines: readonly PlanCommentLine[],
	deps: PlanCommentDeps = defaultDeps,
	skipped: readonly string[] = [],
): Promise<void> {
	if (ctx.isFork || ctx.state !== "open" || !ctx.installationActive || !ctx.project) return;
	try {
		const breakdowns = await deps.planCostBreakdowns(lines.map((l) => l.prPlanId));
		const body = renderPlanComment(planCommentInput(ctx.headSha, lines, breakdowns, skipped));
		const app = await deps.loadApp(ctx.registrationId);
		if (!app) return;
		const host = await deps.host(app, ctx.repo);
		if (!host) return;
		await deps.withCommentLock(ctx.pullRequestId, async (store) => {
			const target = await store.target();
			if (!target || target.headSha !== ctx.headSha) return;
			const res = await host.upsertComment({
				repo: ctx.repo,
				changeRequestNumber: target.number,
				key: PLAN_COMMENT_KEY,
				body,
				...(target.commentId ? { commentId: target.commentId } : {}),
			});
			if (!res.ok) {
				log.warn("[pr-comment] updating the plan comment failed", { reason: res.reason, pullRequestId: ctx.pullRequestId });
				return;
			}
			if (res.value.commentId !== target.commentId) await store.record(res.value.commentId);
		});
	} catch (err) {
		log.warn("[pr-comment] the plan comment was not updated", { err, pullRequestId: ctx.pullRequestId });
	}
}

/**
 * Rewrites the plan-summary comment of the pull request in `ctx` to say it is no longer planned because
 * its project left git mode (git → ui, #8501), so a summary posted earlier does not read as a live
 * verdict. Edits only a comment the pull request already carries — a pull request that never got one
 * gets none — and only while no git-managed project reads its branch (`ctx.project` is null). Returns
 * whether the comment was edited; logs and returns false on any failure, never throws.
 */
export async function markPlanCommentNotManaged(
	ctx: LoopContext,
	deps: Pick<PlanCommentDeps, "loadApp" | "host" | "withCommentLock"> = defaultDeps,
): Promise<boolean> {
	if (ctx.isFork || ctx.state !== "open" || !ctx.installationActive || ctx.project) return false;
	try {
		const body = renderPlanComment({ head_sha: ctx.headSha, environments: [], status: "not_git_managed" });
		return await deps.withCommentLock(ctx.pullRequestId, async (store) => {
			const target = await store.target();
			if (!target?.commentId) return false;
			const app = await deps.loadApp(ctx.registrationId);
			if (!app) return false;
			const host = await deps.host(app, ctx.repo);
			if (!host) return false;
			const res = await host.upsertComment({
				repo: ctx.repo,
				changeRequestNumber: target.number,
				key: PLAN_COMMENT_KEY,
				body,
				commentId: target.commentId,
			});
			if (!res.ok) {
				log.warn("[pr-comment] marking the plan comment not managed failed", { reason: res.reason, pullRequestId: ctx.pullRequestId });
				return false;
			}
			if (res.value.commentId !== target.commentId) await store.record(res.value.commentId);
			return true;
		});
	} catch (err) {
		log.warn("[pr-comment] the plan comment was not marked not managed", { err, pullRequestId: ctx.pullRequestId });
		return false;
	}
}
