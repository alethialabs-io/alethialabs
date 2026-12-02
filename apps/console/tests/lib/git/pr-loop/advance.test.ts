// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G5 (#6879): moving the check forward when a loop job ends, against a fake GitHub API.
//   - A design plan with changes creates one plan row per changed environment, queues each candidate
//     PLAN, and shows the check planning.
//   - Once every row has an answer the check COMPLETES with the plan digest prefix — success when
//     every environment planned and verified.
//   - A design plan with problems fails the check with a count, never the problem text.
//   - A job for a head the pull request moved past changes nothing.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn(), withScope: vi.fn() }));
vi.mock("@/app/server/actions/projects", () => ({
	planPullRequestCandidate: vi.fn(),
	getProjectAsFormData: vi.fn(),
}));

import type { Actor } from "@/lib/authz/types";
import {
	type AdvanceDeps,
	advanceAfterDesignFile,
	advanceAfterLoopJobEnded,
	advanceAfterPlan,
} from "@/lib/git/pr-loop/advance";
import { githubLoopHost } from "@/lib/git/pr-loop/github-host";
import { designFileJobKey, prPlanJobKey } from "@/lib/git/pr-loop/job-keys";
import type { HeadPlanRow, LoopContext } from "@/lib/git/pr-loop/store";
import type { PullRequestCandidatePlan } from "@/app/server/actions/projects";
import type { GitPrPlanStatus } from "@/lib/db/schema";
import { type FakeGitHub, fakeGitHub, TEST_APP } from "./fake-github";

const QUEUED: GitPrPlanStatus = "queued";

const PR = "0b6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d11";
const ROW = "7a1c7f5e-1f4a-4c55-9a51-6f5b2c0e9d22";
const HEAD = "a".repeat(40);
const BLOB = "b".repeat(40);
const ENV = "11111111-1111-4111-8111-111111111111";
const DIGEST = "fedcba9876543210".repeat(4);
const ACTOR: Actor = { userId: "installer", orgId: "org-a", credential: "cli_session" };

/** The live context of PR row `PR` at `HEAD`. */
function context(headSha = HEAD): LoopContext {
	return {
		pullRequestId: PR,
		headSha,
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
}

/** A DESIGN_FILE plan result where environment `ENV` updates its cluster, or has `problems`. */
function designResult(problems: string[] = []) {
	return {
		design_file_result: {
			mode: "plan",
			project: "shop",
			has_changes: true,
			refusal: problems.length > 0 ? "alethia.yaml cannot be applied as written" : "",
			counts: { environments: 0, components: 0, updates: 1, addon_enables: 0, addon_updates: 0 },
			plan: {
				project_id: "proj-1",
				environments: [
					{
						name: "prod",
						action: "unchanged",
						id: ENV,
						problems,
						components: [{ kind: "cluster", action: "update", changes: [{ field: "node_desired_size", to: 3 }] }],
					},
				],
			},
		},
	};
}

/** Recording dependencies over `gh`, with plan rows `rows`. */
function deps(gh: FakeGitHub, rows: HeadPlanRow[], headSha = HEAD) {
	const d = {
		loadLoopContext: vi.fn(async () => context(headSha)),
		planRowHead: vi.fn(async () => ({ pullRequestId: PR, headSha: HEAD })),
		planRowsForHead: vi.fn(async () => rows),
		createPlanRows: vi.fn(async () => [{ id: ROW, environmentId: ENV, status: QUEUED }]),
		setPlanRowStatus: vi.fn(async () => {}),
		recordCheckRun: vi.fn(async () => {}),
		designFileJobFor: vi.fn(
			async (): Promise<{ status: string; executionMetadata: unknown; startedAt: Date | null } | null> => ({
				status: "SUCCESS",
				executionMetadata: designResult(),
				startedAt: new Date(),
			}),
		),
		loadApp: vi.fn(async () => TEST_APP),
		host: vi.fn(async () => githubLoopHost("https://api.github.test", "tok", gh.fetch)),
		loopActor: vi.fn(async () => ACTOR),
		planCandidate: vi.fn(async (): Promise<PullRequestCandidatePlan> => ({ queued: true, jobId: "plan-job" })),
		designRevisionOf: vi.fn(async () => "rev-1"),
	} satisfies AdvanceDeps;
	return d;
}

describe("advanceAfterDesignFile", () => {
	it("queues one candidate plan per changed environment and shows the check planning", async () => {
		const gh = fakeGitHub({ [HEAD]: { "alethia.yaml": { sha: BLOB, content: "project: shop\n" } } });
		const d = deps(gh, [
			{ id: ROW, environmentId: ENV, environmentName: "prod", status: "queued", planSha256: null, verdict: null, jobNotStarted: false },
		]);
		await advanceAfterDesignFile(
			{ job_type: "DESIGN_FILE", idempotency_key: designFileJobKey(PR, HEAD), execution_metadata: designResult() },
			"SUCCESS",
			d,
		);
		expect(d.createPlanRows).toHaveBeenCalledWith(PR, HEAD, BLOB, [ENV], new Map([[ENV, "rev-1"]]));
		expect(d.planCandidate).toHaveBeenCalledWith(ACTOR, ROW);
		const [check] = gh.checks();
		expect(check).toMatchObject({ status: "in_progress" });
		expect(gh.calls.at(-1)?.path).toBe("/repos/acme/shop/check-runs/9001");
	});

	it("fails the check on a design plan with problems, naming the count and not the text", async () => {
		const gh = fakeGitHub();
		const d = deps(gh, []);
		await advanceAfterDesignFile(
			{
				job_type: "DESIGN_FILE",
				idempotency_key: designFileJobKey(PR, HEAD),
				execution_metadata: designResult(["the file says stage x, the server has secret-y"]),
			},
			"SUCCESS",
			d,
		);
		const [check] = gh.checks();
		expect(check).toMatchObject({ status: "completed", conclusion: "failure" });
		expect(JSON.stringify(check)).not.toContain("secret-y");
		expect(d.planCandidate).not.toHaveBeenCalled();
	});

	it("changes nothing for a head the pull request moved past", async () => {
		const gh = fakeGitHub();
		const d = deps(gh, [], "c".repeat(40));
		await advanceAfterDesignFile(
			{ job_type: "DESIGN_FILE", idempotency_key: designFileJobKey(PR, HEAD), execution_metadata: designResult() },
			"SUCCESS",
			d,
		);
		expect(gh.calls).toEqual([]);
		expect(d.createPlanRows).not.toHaveBeenCalled();
	});

	it("fails the check when the design job failed", async () => {
		const gh = fakeGitHub();
		const d = deps(gh, []);
		await advanceAfterDesignFile(
			{ job_type: "DESIGN_FILE", idempotency_key: designFileJobKey(PR, HEAD), execution_metadata: null },
			"FAILED",
			d,
		);
		expect(gh.checks()[0]).toMatchObject({ status: "completed", conclusion: "failure" });
	});

	it("names a design job that ended before a runner started it — a claim-time refusal (#8417)", async () => {
		const gh = fakeGitHub();
		const d = deps(gh, []);
		d.designFileJobFor.mockResolvedValue({ status: "FAILED", executionMetadata: null, startedAt: null });
		await advanceAfterDesignFile(
			{ job_type: "DESIGN_FILE", idempotency_key: designFileJobKey(PR, HEAD), execution_metadata: null },
			"FAILED",
			d,
		);
		expect(d.designFileJobFor).toHaveBeenCalledWith("proj-1", designFileJobKey(PR, HEAD));
		const [check] = gh.checks();
		expect(check).toMatchObject({ status: "completed", conclusion: "failure" });
		expect(JSON.stringify(check)).toContain("The design-file plan job ended before a runner started it");
	});

	it("names a design job a runner started and failed", async () => {
		const gh = fakeGitHub();
		const d = deps(gh, []);
		d.designFileJobFor.mockResolvedValue({ status: "FAILED", executionMetadata: null, startedAt: new Date() });
		await advanceAfterDesignFile(
			{ job_type: "DESIGN_FILE", idempotency_key: designFileJobKey(PR, HEAD), execution_metadata: null },
			"FAILED",
			d,
		);
		expect(JSON.stringify(gh.checks()[0])).toContain("The design-file plan job failed");
	});
});

describe("advanceAfterLoopJobEnded", () => {
	it("completes the check when the last candidate plan never started — refused at claim (#8417)", async () => {
		const gh = fakeGitHub();
		const d = deps(gh, [
			{ id: ROW, environmentId: ENV, environmentName: "prod", status: "failed", planSha256: null, verdict: null, jobNotStarted: true },
		]);
		await advanceAfterLoopJobEnded({ job_type: "PLAN", idempotency_key: prPlanJobKey(ROW), execution_metadata: null }, "FAILED", d);
		const [check] = gh.checks();
		expect(check).toMatchObject({ status: "completed", conclusion: "failure" });
		expect(JSON.stringify(check)).toContain("the candidate plan job ended before a runner started it");
	});

	it("completes the check for a failed design job, and ignores any other job type", async () => {
		const gh = fakeGitHub();
		const d = deps(gh, []);
		await advanceAfterLoopJobEnded(
			{ job_type: "DESIGN_FILE", idempotency_key: designFileJobKey(PR, HEAD), execution_metadata: null },
			"CANCELLED",
			d,
		);
		expect(gh.checks()[0]).toMatchObject({ status: "completed", conclusion: "failure" });
		const other = fakeGitHub();
		const d2 = deps(other, []);
		await advanceAfterLoopJobEnded({ job_type: "DEPLOY", idempotency_key: prPlanJobKey(ROW), execution_metadata: null }, "FAILED", d2);
		expect(d2.loadLoopContext).not.toHaveBeenCalled();
		expect(other.calls).toEqual([]);
	});
});

describe("advanceAfterPlan", () => {
	it("completes the check with the digest prefix once every environment planned", async () => {
		const gh = fakeGitHub();
		const d = deps(gh, [
			{ id: ROW, environmentId: ENV, environmentName: "prod", status: "succeeded", planSha256: DIGEST, verdict: "pass", jobNotStarted: false },
		]);
		await advanceAfterPlan({ job_type: "PLAN", idempotency_key: prPlanJobKey(ROW), execution_metadata: null }, d);
		const [check] = gh.checks();
		expect(check).toMatchObject({ status: "completed", conclusion: "success" });
		const summary = JSON.stringify(check);
		expect(summary).toContain(DIGEST.slice(0, 12));
		expect(summary).not.toContain(DIGEST);
	});

	it("keeps the check open while an environment is still planning", async () => {
		const gh = fakeGitHub();
		const d = deps(gh, [
			{ id: ROW, environmentId: ENV, environmentName: "prod", status: "succeeded", planSha256: DIGEST, verdict: "pass", jobNotStarted: false },
			{ id: "r2", environmentId: "e2", environmentName: "staging", status: "running", planSha256: null, verdict: null, jobNotStarted: false },
		]);
		await advanceAfterPlan({ job_type: "PLAN", idempotency_key: prPlanJobKey(ROW), execution_metadata: null }, d);
		expect(gh.checks()[0]).toMatchObject({ status: "in_progress" });
	});

	it("ignores a PLAN that is not a pull request's", async () => {
		const gh = fakeGitHub();
		const d = deps(gh, []);
		await advanceAfterPlan({ job_type: "PLAN", idempotency_key: null, execution_metadata: null }, d);
		expect(d.planRowHead).not.toHaveBeenCalled();
		expect(gh.calls).toEqual([]);
	});
});

// #8483: the project's `pr_plan_environments` setting limits which changed environments plan here.
describe("the pull-request plan setting", () => {
	const STAGING = "22222222-2222-4222-8222-222222222222";

	/** A DESIGN_FILE plan result where both `prod` (ENV) and `staging` update their cluster. */
	function twoEnvResult() {
		const env = (name: string, id: string) => ({
			name,
			action: "unchanged",
			id,
			components: [{ kind: "cluster", action: "update", changes: [{ field: "node_desired_size", to: 3 }] }],
		});
		return {
			design_file_result: {
				mode: "plan",
				project: "shop",
				has_changes: true,
				refusal: "",
				counts: { environments: 0, components: 0, updates: 2, addon_enables: 0, addon_updates: 0 },
				plan: { project_id: "proj-1", environments: [env("prod", ENV), env("staging", STAGING)] },
			},
		};
	}

	/** The live context with the setting `ids`. */
	function contextWith(ids: readonly string[] | null): LoopContext {
		const ctx = context();
		return { ...ctx, project: ctx.project ? { ...ctx.project, prPlanEnvironmentIds: ids } : null };
	}

	it("plans only the selected environment and names the other as skipped by the setting", async () => {
		const gh = fakeGitHub({ [HEAD]: { "alethia.yaml": { sha: BLOB, content: "project: shop\n" } } });
		const d = deps(gh, [
			{ id: ROW, environmentId: STAGING, environmentName: "staging", status: "queued", planSha256: null, verdict: null, jobNotStarted: false },
		]);
		d.loadLoopContext.mockResolvedValue(contextWith([STAGING]));
		d.createPlanRows.mockResolvedValue([{ id: ROW, environmentId: STAGING, status: QUEUED }]);
		await advanceAfterDesignFile(
			{ job_type: "DESIGN_FILE", idempotency_key: designFileJobKey(PR, HEAD), execution_metadata: twoEnvResult() },
			"SUCCESS",
			d,
		);
		expect(d.createPlanRows).toHaveBeenCalledWith(PR, HEAD, BLOB, [STAGING], new Map([[STAGING, "rev-1"]]));
		expect(d.designRevisionOf).toHaveBeenCalledTimes(1);
		const summary = JSON.stringify(gh.checks());
		expect(summary).toContain("**prod**: skipped");
		expect(summary).not.toContain("**staging**: skipped");
	});

	it("completes neutral, planning nothing, when the setting skips every changed environment", async () => {
		const gh = fakeGitHub({ [HEAD]: { "alethia.yaml": { sha: BLOB, content: "project: shop\n" } } });
		const planComment = vi.fn(async () => {});
		const d = { ...deps(gh, []), planComment };
		d.loadLoopContext.mockResolvedValue(contextWith(["33333333-3333-4333-8333-333333333333"]));
		await advanceAfterDesignFile(
			{ job_type: "DESIGN_FILE", idempotency_key: designFileJobKey(PR, HEAD), execution_metadata: twoEnvResult() },
			"SUCCESS",
			d,
		);
		expect(d.createPlanRows).not.toHaveBeenCalled();
		expect(d.planCandidate).not.toHaveBeenCalled();
		const [check] = gh.checks();
		expect(check).toMatchObject({ status: "completed", conclusion: "neutral" });
		expect(JSON.stringify(check)).toContain("skip every changed environment");
		expect(planComment).toHaveBeenCalledWith(expect.objectContaining({ pullRequestId: PR }), [], ["prod", "staging"]);
	});

	it("keeps success when every selected environment planned, whatever was skipped", async () => {
		const gh = fakeGitHub();
		const d = deps(gh, [
			{ id: ROW, environmentId: STAGING, environmentName: "staging", status: "succeeded", planSha256: DIGEST, verdict: "pass", jobNotStarted: false },
		]);
		d.designFileJobFor.mockResolvedValue({ status: "SUCCESS", executionMetadata: twoEnvResult(), startedAt: new Date() });
		await advanceAfterPlan({ job_type: "PLAN", idempotency_key: prPlanJobKey(ROW), execution_metadata: null }, d);
		const [check] = gh.checks();
		expect(check).toMatchObject({ status: "completed", conclusion: "success" });
		expect(JSON.stringify(check)).toContain("**prod**: skipped");
	});

	it("plans every changed environment when the setting is the default", async () => {
		const gh = fakeGitHub({ [HEAD]: { "alethia.yaml": { sha: BLOB, content: "project: shop\n" } } });
		const d = deps(gh, []);
		d.loadLoopContext.mockResolvedValue(contextWith(null));
		await advanceAfterDesignFile(
			{ job_type: "DESIGN_FILE", idempotency_key: designFileJobKey(PR, HEAD), execution_metadata: twoEnvResult() },
			"SUCCESS",
			d,
		);
		expect(d.createPlanRows).toHaveBeenCalledWith(PR, HEAD, BLOB, [ENV, STAGING], expect.any(Map));
	});
});
