// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The idempotency keys of the jobs the pull-request loop queues (spec git-app-pr-loop.md §4.4, GIT-G5).
//
// THE KEY IS THE LINK. A job the loop queues carries one of these in `jobs.idempotency_key`, and the
// key is how the loop finds its own work again when the job ends:
//
//   - `git-pr-design:<pull request row id>:<head sha>` — the DESIGN_FILE job that plans the design
//     file at one head of one pull request. A DESIGN_FILE job has no environment, so no
//     `git_pr_plans` row can point at it (that table's trigger admits only PLAN jobs); the key is
//     what ties it to the pull request and the head it planned.
//   - `git-pr-plan:<git_pr_plans row id>` — the PLAN job of one environment's candidate design. The
//     `git_pr_plans` row also points at it (`plan_job_id`); the key makes the enqueue at most once.
//   - `git-proposal:<project id>:<nonce>` — the DESIGN_FILE job that renders a project's
//     `alethia.yaml` for the proposal pull request (proposal.ts). Its end opens the pull request.
//
// Because the unique index `uq_jobs_idempotency_key` covers (org, project, user, key), queuing the
// same head twice — a redelivered webhook, two replicas — inserts one job. That is the handler's
// idempotency on (repository, head SHA) the spec asks for, held by the database.
//
// The approval keys the same column holds are 64 lowercase hex characters (app/server/actions/
// projects.ts, `approvalKeyScope`); these start with a prefix that contains a colon, so the two
// kinds can never be equal.

/** The prefix of a design-file job key. */
const DESIGN_FILE_PREFIX = "git-pr-design";

/** The prefix of a candidate-plan job key. */
const PLAN_PREFIX = "git-pr-plan";

/** A row id: a lowercase UUID, as Postgres returns them. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A full commit id, as the git tables store them (lib/db/schema/git-app.ts, `COMMIT_SHA`). */
const COMMIT_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** The key of the DESIGN_FILE job that plans pull request `pullRequestId` at `headSha`. */
export function designFileJobKey(pullRequestId: string, headSha: string): string {
	return `${DESIGN_FILE_PREFIX}:${pullRequestId}:${headSha}`;
}

/** The pull request and head a design-file job key names, or null when `key` is not one. */
export function parseDesignFileJobKey(
	key: string | null | undefined,
): { pullRequestId: string; headSha: string } | null {
	if (!key) return null;
	const parts = key.split(":");
	if (parts.length !== 3 || parts[0] !== DESIGN_FILE_PREFIX) return null;
	const [, pullRequestId, headSha] = parts;
	if (!UUID.test(pullRequestId) || !COMMIT_SHA.test(headSha)) return null;
	return { pullRequestId, headSha };
}

/** The key of the PLAN job that plans `git_pr_plans` row `prPlanId`. */
export function prPlanJobKey(prPlanId: string): string {
	return `${PLAN_PREFIX}:${prPlanId}`;
}

/** The `git_pr_plans` row id a candidate-plan job key names, or null when `key` is not one. */
export function parsePrPlanJobKey(key: string | null | undefined): string | null {
	if (!key) return null;
	const parts = key.split(":");
	if (parts.length !== 2 || parts[0] !== PLAN_PREFIX) return null;
	return UUID.test(parts[1]) ? parts[1] : null;
}

/** The prefix of a proposal-render job key. */
const PROPOSAL_PREFIX = "git-proposal";

/**
 * The key of the DESIGN_FILE job that renders project `projectId` for a proposal pull request.
 * `nonce` makes each request its own job: proposing again after a closed proposal must render again.
 */
export function proposalJobKey(projectId: string, nonce: number): string {
	return `${PROPOSAL_PREFIX}:${projectId}:${nonce}`;
}

/** The project a proposal-render job key names, or null when `key` is not one. */
export function parseProposalJobKey(key: string | null | undefined): string | null {
	if (!key) return null;
	const parts = key.split(":");
	if (parts.length !== 3 || parts[0] !== PROPOSAL_PREFIX) return null;
	if (!UUID.test(parts[1]) || !/^[0-9]{1,16}$/.test(parts[2])) return null;
	return parts[1];
}
