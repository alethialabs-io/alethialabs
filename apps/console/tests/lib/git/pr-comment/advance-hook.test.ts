// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G11 (#6886): the loop asks for the plan-summary comment from ONE place — when the check of a head
// completes — and never while an environment is still planning.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn(), withScope: vi.fn() }));
vi.mock("@/app/server/actions/projects", () => ({
	planPullRequestCandidate: vi.fn(),
	getProjectAsFormData: vi.fn(),
}));
const syncAdvance = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/lib/git/sync/sync", () => ({ advanceAfterSyncDesignFile: syncAdvance }));

import type { PullRequestCandidatePlan } from "@/app/server/actions/projects";
import type { Actor } from "@/lib/authz/types";
import type { GitPrPlanStatus } from "@/lib/db/schema";
import { type AdvanceDeps, advanceAfterLoopJobEnded, advanceAfterPlan } from "@/lib/git/pr-loop/advance";
import { githubLoopHost } from "@/lib/git/pr-loop/github-host";
import { prPlanJobKey } from "@/lib/git/pr-loop/job-keys";
import type { HeadPlanRow, LoopContext } from "@/lib/git/pr-loop/store";
import { syncJobKey } from "@/lib/git/sync/keys";
import { fakeGitHub, TEST_APP } from "../pr-loop/fake-github";

const PR = "0b6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d11";
const ROW = "7a1c7f5e-1f4a-4c55-9a51-6f5b2c0e9d22";
const HEAD = "a".repeat(40);
const DIGEST = "fedcba9876543210".repeat(4);
const ACTOR: Actor = { userId: "installer", orgId: "org-a", credential: "cli_session" };
const QUEUED: GitPrPlanStatus = "queued";

const CTX: LoopContext = {
	pullRequestId: PR,
	headSha: HEAD,
	checkRunId: "9001",
	state: "open",
	isFork: false,
	repo: { installationId: "100", repositoryId: "4242", owner: "acme", name: "shop" },
	registrationId: null,
	installationActive: true,
	installedBy: "installer",
	orgId: "org-a",
	project: { projectId: "proj-1", orgId: "org-a", designBranch: "main", designPath: "alethia.yaml" },
};

/** Dependencies with plan rows `rows` and a recording comment hook. */
function deps(rows: HeadPlanRow[]) {
	const gh = fakeGitHub();
	return {
		loadLoopContext: vi.fn(async () => CTX),
		planRowHead: vi.fn(async () => ({ pullRequestId: PR, headSha: HEAD })),
		planRowsForHead: vi.fn(async () => rows),
		createPlanRows: vi.fn(async () => [{ id: ROW, environmentId: "e1", status: QUEUED }]),
		setPlanRowStatus: vi.fn(async () => {}),
		recordCheckRun: vi.fn(async () => {}),
		designFileJobFor: vi.fn(async () => null),
		loadApp: vi.fn(async () => TEST_APP),
		host: vi.fn(async () => githubLoopHost("https://api.github.test", "tok", gh.fetch)),
		loopActor: vi.fn(async () => ACTOR),
		planCandidate: vi.fn(async (): Promise<PullRequestCandidatePlan> => ({ queued: true, jobId: "plan-job" })),
		designRevisionOf: vi.fn(async () => "rev-1"),
		planComment: vi.fn(async () => {}),
	} satisfies AdvanceDeps;
}

const DONE: HeadPlanRow = {
	id: ROW,
	environmentId: "e1",
	environmentName: "prod",
	status: "succeeded",
	planSha256: DIGEST,
	verdict: "pass",
	jobNotStarted: false,
};

describe("the loop's comment hook", () => {
	it("asks for the comment once the head's check completes, with each row's line", async () => {
		const d = deps([DONE]);
		await advanceAfterPlan({ job_type: "PLAN", idempotency_key: prPlanJobKey(ROW), execution_metadata: null }, d);
		expect(d.planComment).toHaveBeenCalledTimes(1);
		expect(d.planComment).toHaveBeenCalledWith(CTX, [
			{ prPlanId: ROW, line: { name: "prod", state: "planned", verdict: "pass", digest: DIGEST } },
		], []);
	});

	it("does not ask while an environment is still planning", async () => {
		const d = deps([
			DONE,
			{ id: "r2", environmentId: "e2", environmentName: "stage", status: "running", planSha256: null, verdict: null, jobNotStarted: false },
		]);
		await advanceAfterPlan({ job_type: "PLAN", idempotency_key: prPlanJobKey(ROW), execution_metadata: null }, d);
		expect(d.planComment).not.toHaveBeenCalled();
	});

	it("does not ask for a merge's sync job (GIT-G6), which is a DESIGN_FILE job with a sync key", async () => {
		const d = deps([DONE]);
		await advanceAfterLoopJobEnded(
			{ job_type: "DESIGN_FILE", idempotency_key: syncJobKey(PR, "b".repeat(40)), execution_metadata: null },
			"FAILED",
			d,
		);
		expect(syncAdvance).toHaveBeenCalledTimes(1);
		expect(d.planComment).not.toHaveBeenCalled();
		expect(d.planRowsForHead).not.toHaveBeenCalled();
	});
});
