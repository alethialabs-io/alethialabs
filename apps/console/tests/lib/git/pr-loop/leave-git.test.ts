// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8501: a project that leaves git mode ends the loop on its open pull requests, against a fake GitHub
// API (lib/git/pr-loop/leave-git.ts).
//   - An open pull request whose check is running: after the switch the check completes `neutral` in
//     the fixed words of `not_git_managed`, its queued loop jobs are cancelled through the cancel path,
//     and its plan comment is rewritten. A candidate plan that ends afterwards changes nothing.
//   - Repeating it sends the same check again: idempotent.
//   - Nothing happens while another git-managed project reads the branch, for another org's row, or for
//     a pull request that never got a check (no check is created).
//   - A refused cancel or a GitHub failure never throws and never stops the other pull requests.

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn(), withScope: vi.fn() }));
vi.mock("@/lib/jobs/cancel", () => ({ cancelJobAs: vi.fn() }));
vi.mock("@/lib/jobs/visibility", () => ({ jobVisibleTo: vi.fn() }));
vi.mock("@/app/server/actions/projects", () => ({
	planPullRequestCandidate: vi.fn(),
	getProjectAsFormData: vi.fn(),
}));

import type { PullRequestCandidatePlan } from "@/app/server/actions/projects";
import type { Actor } from "@/lib/authz/types";
import { type AdvanceDeps, advanceAfterDesignFile, advanceAfterPlan } from "@/lib/git/pr-loop/advance";
import { githubLoopHost } from "@/lib/git/pr-loop/github-host";
import { designFileJobKey, prPlanJobKey } from "@/lib/git/pr-loop/job-keys";
import { type LeaveGitDeps, settleLoopOnLeavingGit } from "@/lib/git/pr-loop/leave-git";
import type { LoopContext } from "@/lib/git/pr-loop/store";
import { type FakeGitHub, fakeGitHub, TEST_APP } from "./fake-github";

const PR = "0b6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d11";
const PR2 = "0b6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d12";
const ROW = "7a1c7f5e-1f4a-4c55-9a51-6f5b2c0e9d22";
const HEAD = "a".repeat(40);
const BLOB = "b".repeat(40);
const ENV = "11111111-1111-4111-8111-111111111111";
const OWNER: Actor = { userId: "owner", orgId: "org-a", credential: "session" };
const SOURCE = { projectId: "proj-1", repoRowId: "repo-row-1", branch: "main" };
const PROJECT = { projectId: "proj-1", orgId: "org-a", designBranch: "main", designPath: "alethia.yaml" };

/** The loop context of pull request row `id`; `project` null once no git-managed project reads the branch. */
function context(id: string, over: Partial<LoopContext> = {}): LoopContext {
	return {
		pullRequestId: id,
		headSha: HEAD,
		checkRunId: "9001",
		state: "open",
		isFork: false,
		repo: { installationId: "100", repositoryId: "4242", owner: "acme", name: "shop" },
		registrationId: null,
		installationActive: true,
		installedBy: "installer",
		orgId: "org-a",
		project: null,
		...over,
	};
}

/** Recording leave-git dependencies over `gh`, answering `contexts` by pull request id. */
function deps(gh: FakeGitHub, contexts: Record<string, LoopContext>) {
	return {
		openPullRequests: vi.fn(async () => Object.keys(contexts)),
		loadLoopContext: vi.fn(async (id: string) => contexts[id] ?? null),
		queuedLoopJobs: vi.fn(async () => ["plan-job", "design-job"]),
		cancelJob: vi.fn(async () => true),
		loadApp: vi.fn(async () => TEST_APP),
		host: vi.fn(async () => githubLoopHost("https://api.github.test", "tok", gh.fetch)),
		markComment: vi.fn(async () => true),
	} satisfies LeaveGitDeps;
}

/** A DESIGN_FILE plan result where environment `ENV` updates its cluster. */
function designResult() {
	return {
		design_file_result: {
			mode: "plan",
			project: "shop",
			has_changes: true,
			refusal: "",
			counts: { environments: 0, components: 0, updates: 1, addon_enables: 0, addon_updates: 0 },
			plan: {
				project_id: "proj-1",
				environments: [
					{ name: "prod", action: "unchanged", id: ENV, problems: [], components: [{ kind: "cluster", action: "update", changes: [{ field: "node_desired_size", to: 3 }] }] },
				],
			},
		},
	};
}

/** Loop dependencies over `gh` for a pull request whose context is `ctx()` at call time. */
function advanceDeps(gh: FakeGitHub, ctx: () => LoopContext) {
	return {
		loadLoopContext: vi.fn(async () => ctx()),
		planRowHead: vi.fn(async () => ({ pullRequestId: PR, headSha: HEAD })),
		planRowsForHead: vi.fn(async () => [
			{ id: ROW, environmentId: ENV, environmentName: "prod", status: "queued" as const, planSha256: null, verdict: null, jobNotStarted: false },
		]),
		createPlanRows: vi.fn(async () => [{ id: ROW, environmentId: ENV, status: "queued" as const }]),
		setPlanRowStatus: vi.fn(async () => {}),
		recordCheckRun: vi.fn(async () => {}),
		designFileJobFor: vi.fn(async () => ({ status: "SUCCESS", executionMetadata: designResult(), startedAt: new Date() })),
		loadApp: vi.fn(async () => TEST_APP),
		host: vi.fn(async () => githubLoopHost("https://api.github.test", "tok", gh.fetch)),
		loopActor: vi.fn(async () => OWNER),
		planCandidate: vi.fn(async (): Promise<PullRequestCandidatePlan> => ({ queued: true, jobId: "plan-job" })),
		designRevisionOf: vi.fn(async () => "rev-1"),
		planComment: vi.fn(async () => {}),
	} satisfies AdvanceDeps;
}

describe("settleLoopOnLeavingGit", () => {
	it("completes a running check neutral after the switch, cancels the queued jobs, and a late plan changes nothing", async () => {
		const gh = fakeGitHub({ [HEAD]: { "alethia.yaml": { sha: BLOB, content: "project: shop\n" } } });
		// Before the switch: the project is git-managed and its candidate plan is running.
		let project: LoopContext["project"] = PROJECT;
		const loop = advanceDeps(gh, () => context(PR, { project }));
		await advanceAfterDesignFile(
			{ job_type: "DESIGN_FILE", idempotency_key: designFileJobKey(PR, HEAD), execution_metadata: designResult() },
			"SUCCESS",
			loop,
		);
		expect(gh.checks().at(-1)).toMatchObject({ status: "in_progress" });

		// The switch commits: no git-managed project reads the branch any more.
		project = null;
		const d = deps(gh, { [PR]: context(PR) });
		const result = await settleLoopOnLeavingGit(OWNER, SOURCE, d);

		expect(result).toEqual({ checks: 1, comments: 1, cancelled: 2 });
		expect(d.openPullRequests).toHaveBeenCalledWith("repo-row-1", "main");
		expect(d.queuedLoopJobs).toHaveBeenCalledWith("proj-1", [{ pullRequestId: PR, headSha: HEAD }]);
		expect(d.cancelJob).toHaveBeenCalledWith(OWNER, "proj-1", "plan-job");
		expect(d.cancelJob).toHaveBeenCalledWith(OWNER, "proj-1", "design-job");
		expect(gh.calls.at(-1)?.path).toBe("/repos/acme/shop/check-runs/9001");
		expect(gh.checks().at(-1)).toMatchObject({
			name: "Alethia plan",
			status: "completed",
			conclusion: "neutral",
			output: { title: "Not planned: this project is no longer managed in git" },
		});

		// A candidate plan that ends after the switch finds no git-managed project: no call reaches GitHub.
		const before = gh.calls.length;
		await advanceAfterPlan({ job_type: "PLAN", idempotency_key: prPlanJobKey(ROW), execution_metadata: null }, loop);
		expect(gh.calls).toHaveLength(before);
	});

	it("is idempotent: a second run sends the same neutral check again", async () => {
		const gh = fakeGitHub();
		const d = deps(gh, { [PR]: context(PR) });
		await settleLoopOnLeavingGit(OWNER, SOURCE, d);
		await settleLoopOnLeavingGit(OWNER, SOURCE, d);
		const [first, second] = gh.checks();
		expect(gh.checks()).toHaveLength(2);
		expect(second).toEqual({ ...first, completed_at: second?.completed_at });
	});

	it("changes nothing while another git-managed project reads the branch, or for another org's row", async () => {
		const gh = fakeGitHub();
		const d = deps(gh, {
			[PR]: context(PR, { project: { ...PROJECT, projectId: "proj-2" } }),
			[PR2]: context(PR2, { orgId: "org-b" }),
		});
		expect(await settleLoopOnLeavingGit(OWNER, SOURCE, d)).toEqual({ checks: 0, comments: 0, cancelled: 0 });
		expect(d.queuedLoopJobs).not.toHaveBeenCalled();
		expect(d.markComment).not.toHaveBeenCalled();
		expect(gh.calls).toHaveLength(0);
	});

	it("creates no check for a pull request that never had one, but still rewrites its comment", async () => {
		const gh = fakeGitHub();
		const d = deps(gh, { [PR]: context(PR, { checkRunId: null }) });
		d.queuedLoopJobs.mockResolvedValue([]);
		expect(await settleLoopOnLeavingGit(OWNER, SOURCE, d)).toEqual({ checks: 0, comments: 1, cancelled: 0 });
		expect(gh.calls).toHaveLength(0);
	});

	it("never throws: a refused cancel and a failed check leave the other pull requests settled", async () => {
		const gh = fakeGitHub();
		const d = deps(gh, { [PR]: context(PR, { checkRunId: "not-a-github-id" }), [PR2]: context(PR2, { checkRunId: "9002" }) });
		d.cancelJob.mockRejectedValueOnce(new Error("forbidden"));
		const result = await settleLoopOnLeavingGit(OWNER, SOURCE, d);
		expect(result).toEqual({ checks: 1, comments: 2, cancelled: 1 });
		expect(gh.calls.map((c) => c.path)).toEqual(["/repos/acme/shop/check-runs/9002"]);
		// One token for the one repository.
		expect(d.host).toHaveBeenCalledTimes(1);
	});
});
