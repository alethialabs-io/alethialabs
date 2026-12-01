// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHEN A MERGE IS AN APPROVAL (spec git-app-pr-loop.md §4.6, decisions D1 / M25), as one pure function.
//
// A merge into the design branch mints the deploy approval of one environment only when ALL of these
// hold; each failed one is named, and any failed one sends that environment to a console approval
// request instead (lib/git/sync/deploy.ts):
//
//   reviewed_plan   the pull request's check planned this environment at the merged head: its plan row
//                   succeeded and names the PLAN job.
//   check_passed    the check on the merged head passed: every plan row of that head succeeded.
//   digest          that plan carries a digest (what the deploy is bound to).
//   verify          its verification did not fail. A failed verification is never waived by a merge.
//   file            the merged file is the file that was planned: the blob at the merge commit equals
//                   the blob the plan row recorded.
//   design          the stored design has not moved since the plan: the environment's design revision
//                   before the sync equals the one the plan row recorded.
//   ttl             the plan is younger than the org's approval TTL.
//   branch          the target branch is protected. `unknown` counts as unprotected (git-provider.ts).
//   merger_human    the merger is a person, not a bot.
//   merger_linked   the merger's GitHub account is linked to an Alethia user.
//   merger_deploy   that Alethia user may deploy the project, today.
//
// Destroy is never in this table: nothing reachable from a merge queues one.

/** Every reason a merge is not taken as an environment's approval. */
export const MERGE_APPROVAL_BLOCKERS = [
	"no_reviewed_plan",
	"check_not_passed",
	"no_digest",
	"verify_failed",
	"file_changed",
	"design_moved",
	"plan_expired",
	"branch_not_protected",
	"merger_is_bot",
	"merger_not_linked",
	"merger_cannot_deploy",
	// Not conditions, but what the deploy road met after they held (deploy.ts): the org's policy would
	// not let the merger approve, or the queue refused the deploy of the reviewed plan.
	"merger_cannot_approve",
	"deploy_refused",
] as const;

/** One of {@link MERGE_APPROVAL_BLOCKERS}. */
export type MergeApprovalBlocker = (typeof MERGE_APPROVAL_BLOCKERS)[number];

/** The plan row of one environment at the merged head, as the conditions read it. */
export interface ReviewedPlanFacts {
	status: string;
	planJobId: string | null;
	planSha256: string | null;
	/** The plan job's verify verdict, when it reported one. */
	verdict: string | null;
	fileBlobSha: string;
	designRevision: string | null;
	/** When the plan job finished (or, failing that, was queued). */
	plannedAt: Date | null;
}

/** Everything the conditions are evaluated over, for one environment. */
export interface MergeApprovalInput {
	/** The environment's plan row at the merged head, or null when the check did not plan it. */
	plan: ReviewedPlanFacts | null;
	/** True when every plan row of the merged head succeeded. */
	headCheckPassed: boolean;
	/** The blob of the design file at the merge commit. */
	mergedBlobSha: string;
	/** The environment's design revision just before the sync wrote it, or null when it could not be read. */
	revisionBeforeSync: string | null;
	approvalTtlMinutes: number;
	now: Date;
	branchProtection: "protected" | "unprotected" | "unknown";
	merger: {
		/** True when GitHub names the merger a bot. */
		isBot: boolean;
		/** The Alethia user the merger's GitHub account is linked to, or null. */
		userId: string | null;
		/** True when that user may deploy the project now. */
		mayDeploy: boolean;
	};
}

/** True when `login` is a GitHub App's bot account (`name[bot]`) — the one form a bot merger takes. */
export function isBotLogin(login: string | null): boolean {
	return login !== null && login.endsWith("[bot]");
}

/**
 * The conditions of §4.6 that do NOT hold for one environment, in {@link MERGE_APPROVAL_BLOCKERS}
 * order. Empty means the merge is that environment's approval.
 */
export function mergeApprovalBlockers(input: MergeApprovalInput): MergeApprovalBlocker[] {
	const out: MergeApprovalBlocker[] = [];
	const plan = input.plan;
	const reviewed = plan !== null && plan.status === "succeeded" && plan.planJobId !== null;
	if (!reviewed) out.push("no_reviewed_plan");
	if (!input.headCheckPassed) out.push("check_not_passed");
	if (plan === null || !plan.planSha256) out.push("no_digest");
	if (plan !== null && plan.verdict === "fail") out.push("verify_failed");
	if (plan === null || plan.fileBlobSha !== input.mergedBlobSha) out.push("file_changed");
	if (plan === null || plan.designRevision === null || plan.designRevision !== input.revisionBeforeSync) {
		out.push("design_moved");
	}
	const ttlMs = input.approvalTtlMinutes * 60_000;
	if (plan === null || plan.plannedAt === null || input.now.getTime() - plan.plannedAt.getTime() > ttlMs) {
		out.push("plan_expired");
	}
	if (input.branchProtection !== "protected") out.push("branch_not_protected");
	if (input.merger.isBot) out.push("merger_is_bot");
	if (input.merger.userId === null) out.push("merger_not_linked");
	else if (!input.merger.mayDeploy) out.push("merger_cannot_deploy");
	return out;
}
