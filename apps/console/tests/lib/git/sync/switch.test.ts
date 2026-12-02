// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8485: the first sync of a ui → git switch, against a fake GitHub API at the fetch boundary and
// recording collaborators.
//   - The switch's proposal pull request closing is recorded; only a MERGE queues the first sync, and
//     only for the project whose proposal branch it is.
//   - That sync is the same DESIGN_FILE plan, under the same `git-sync:` key, as a git project's sync.
//   - A first sync that plans NO change flips the project to git at the merge commit; anything else
//     keeps it UI-managed and says why on the merge commit's sync check, with fixed words.
//   - A cancel (or a new target) between the plan and its end flips nothing.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn(), withScope: vi.fn() }));
vi.mock("@/app/server/actions/projects", () => ({
	getProjectAsFormData: vi.fn(),
	planProject: vi.fn(),
	provisionProject: vi.fn(),
}));

import type { Actor } from "@/lib/authz/types";
import { readDesignFilePlanResult } from "@/lib/git/pr-loop/candidate";
import type { PullRequestFacts } from "@/lib/git/pr-loop/store";
import { githubSyncHost } from "@/lib/git/sync/host";
import { parseSyncJobKey, syncJobKey } from "@/lib/git/sync/keys";
import type { MergedPullRequest } from "@/lib/git/sync/store";
import { renderSyncCheck, SWITCH_REFUSALS } from "@/lib/git/sync/summary";
import { advanceAfterSwitchSync, handleSwitchPullRequestClosed, type SwitchSyncDeps, startSwitchSync } from "@/lib/git/sync/switch";
import { switchRefusalOf } from "@/lib/git/sync/switch-refusal";
import { type FakeGitHub, fakeGitHub, TEST_APP } from "../pr-loop/fake-github";

const PR = "0b6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d11";
const PROJECT = "7c1d2e3f-0000-4000-8000-000000000001";
const HEAD = "a".repeat(40);
const MERGE = "c".repeat(40);
const ENV = "11111111-1111-4111-8111-111111111111";
const ACTOR: Actor = { userId: "installer", orgId: "org-a", credential: "cli_session" };
const DESIGN = "project: shop\nenvironments:\n  - name: prod\n";

/** The merged switch pull request. */
function merged(overrides: Partial<MergedPullRequest> = {}): MergedPullRequest {
	return {
		pullRequestId: PR,
		number: 3,
		repoRowId: "repo-row",
		headSha: HEAD,
		mergeSha: MERGE,
		mergedAt: new Date("2026-12-02T10:00:00Z"),
		mergedById: "555",
		mergedByLogin: "alice",
		repo: { installationId: "100", repositoryId: "4242", owner: "acme", name: "shop" },
		registrationId: null,
		installationActive: true,
		installedBy: "installer",
		orgId: "org-a",
		project: { projectId: PROJECT, orgId: "org-a", designBranch: "main", designPath: "alethia.yaml" },
		lastSyncedSha: null,
		...overrides,
	};
}

/** A DESIGN_FILE plan result: no change, a change, problems, or a new environment. */
function planResult(kind: "no_change" | "change" | "problems" | "new_env") {
	return {
		design_file_result: {
			mode: "plan",
			project: "shop",
			has_changes: kind !== "no_change",
			refusal: kind === "problems" ? "alethia.yaml cannot be applied as written" : "",
			counts: { environments: 0, components: 0, updates: 0, addon_enables: 0, addon_updates: 0 },
			plan: {
				project_id: PROJECT,
				environments: [
					{ name: "prod", action: "unchanged", id: ENV, problems: [], components: kind === "change" ? [{ kind: "cluster", action: "update", changes: [] }] : [], addons: [] },
					...(kind === "new_env" ? [{ name: "staging", action: "create", problems: [], components: [], addons: [] }] : []),
				],
			},
		},
	};
}

/** The switch's sync job. */
function syncJob(kind: Parameters<typeof planResult>[0] = "no_change", attempt = 0) {
	return { job_type: "DESIGN_FILE" as const, idempotency_key: syncJobKey(PR, MERGE, attempt), execution_metadata: planResult(kind) };
}

/** A fake GitHub serving the merged file. */
function github(): FakeGitHub {
	return fakeGitHub({ [MERGE]: { "alethia.yaml": { sha: "b".repeat(40), content: DESIGN } } });
}

/** The check-run bodies the switch SENT. */
function sentChecks(gh: FakeGitHub): Array<Record<string, unknown>> {
	return gh.calls.filter((c) => c.method !== "GET" && c.path.includes("/check-runs")).map((c) => c.body ?? {});
}

/** Recording collaborators over `gh`. */
function deps(gh: FakeGitHub, overrides: Partial<SwitchSyncDeps> = {}) {
	return {
		loopActor: vi.fn(async (): Promise<Actor | null> => ACTOR),
		enqueueSyncPlan: vi.fn(async () => ({ jobId: "switch-job", created: true })),
		mayEdit: vi.fn(async () => true),
		loadSwitchMerge: vi.fn(async (): Promise<MergedPullRequest | null> => merged()),
		projectOfSyncJob: vi.fn(async (): Promise<string | null> => PROJECT),
		loadApp: vi.fn(async () => TEST_APP),
		host: vi.fn(async () => githubSyncHost("https://api.github.test", "tok", gh.fetch)),
		completeSwitchToGit: vi.fn(async () => "switched" as const),
		findSwitchingProject: vi.fn(async (): Promise<string | null> => PROJECT),
		upsertPullRequest: vi.fn(async () => ({ id: PR })),
		...overrides,
	} satisfies SwitchSyncDeps;
}

/** The facts of the switch's pull request closing. */
function closed(overrides: Partial<PullRequestFacts> = {}): PullRequestFacts {
	return {
		repoRowId: "repo-row",
		number: 3,
		headSha: HEAD,
		headRef: `alethia/proposal-${PROJECT.slice(0, 8)}`,
		baseRef: "main",
		state: "merged",
		isFork: false,
		authorId: null,
		authorLogin: null,
		mergedById: "555",
		mergedByLogin: "alice",
		mergeCommitSha: MERGE,
		mergedAt: new Date("2026-12-02T10:00:00Z"),
		...overrides,
	};
}

describe("the switch's pull request closing", () => {
	it("records a merge and queues the first sync, under the sync's own key", async () => {
		const gh = github();
		const d = deps(gh);
		await handleSwitchPullRequestClosed(closed(), "org-a", d);
		expect(d.findSwitchingProject).toHaveBeenCalledWith({
			repoRowId: "repo-row",
			baseRef: "main",
			headRef: `alethia/proposal-${PROJECT.slice(0, 8)}`,
			orgId: "org-a",
		});
		expect(d.upsertPullRequest).toHaveBeenCalledWith(closed());
		expect(d.loadSwitchMerge).toHaveBeenCalledWith(PR, PROJECT);
		expect(d.enqueueSyncPlan).toHaveBeenCalledWith(ACTOR, {
			projectId: PROJECT,
			key: syncJobKey(PR, MERGE),
			content: DESIGN,
			valuesFiles: {},
		});
		expect(sentChecks(gh)).toEqual([expect.objectContaining({ name: "Alethia sync", head_sha: MERGE, status: "in_progress" })]);
	});

	it("records a pull request closed without merging, and queues nothing", async () => {
		const d = deps(github());
		await handleSwitchPullRequestClosed(closed({ state: "closed", mergeCommitSha: null, mergedAt: null }), "org-a", d);
		expect(d.upsertPullRequest).toHaveBeenCalledOnce();
		expect(d.enqueueSyncPlan).not.toHaveBeenCalled();
	});

	it("ignores a pull request that is not a proposal, a fork, an open one, or one no switching project opened", async () => {
		for (const facts of [closed({ headRef: "feature/x" }), closed({ isFork: true }), closed({ state: "open" })]) {
			const d = deps(github());
			await handleSwitchPullRequestClosed(facts, "org-a", d);
			expect(d.findSwitchingProject).not.toHaveBeenCalled();
			expect(d.upsertPullRequest).not.toHaveBeenCalled();
		}
		const d = deps(github(), { findSwitchingProject: vi.fn(async () => null) });
		await handleSwitchPullRequestClosed(closed(), "org-a", d);
		expect(d.upsertPullRequest).not.toHaveBeenCalled();
	});

	it("queues nothing for a switch that is no longer live", async () => {
		const d = deps(github(), { loadSwitchMerge: vi.fn(async () => null) });
		expect(await startSwitchSync(PR, PROJECT, d)).toEqual({ kind: "not_queued", reason: "not_live" });
		const gone = deps(github(), { loadSwitchMerge: vi.fn(async () => merged({ installationActive: false })) });
		expect(await startSwitchSync(PR, PROJECT, gone)).toEqual({ kind: "not_queued", reason: "not_live" });
		expect(d.enqueueSyncPlan).not.toHaveBeenCalled();
	});

	it("keys a retry as its attempt of the same merge commit", async () => {
		const d = deps(github());
		expect(await startSwitchSync(PR, PROJECT, d, 2)).toEqual({ kind: "queued", jobId: "switch-job", created: true });
		expect(d.enqueueSyncPlan).toHaveBeenCalledWith(ACTOR, expect.objectContaining({ key: syncJobKey(PR, MERGE, 2) }));
	});
});

describe("the end of the switch's first sync", () => {
	it("flips the project to git when the merged file plans no change", async () => {
		const gh = github();
		const d = deps(gh);
		expect(await advanceAfterSwitchSync(syncJob("no_change"), "SUCCESS", { pullRequestId: PR, mergeSha: MERGE }, d)).toEqual({
			kind: "switched",
		});
		expect(d.completeSwitchToGit).toHaveBeenCalledWith(ACTOR, {
			projectId: PROJECT,
			repoRowId: "repo-row",
			branch: "main",
			path: "alethia.yaml",
			mergeSha: MERGE,
		});
		expect(sentChecks(gh)).toEqual([expect.objectContaining({ conclusion: "success", head_sha: MERGE })]);
	});

	it.each([
		["change", "SUCCESS", "plans_change"],
		["problems", "SUCCESS", "design_refused"],
		["new_env", "SUCCESS", "new_environment"],
		["no_change", "FAILED", "design_failed"],
	] as const)("keeps a %s plan (%s) UI-managed, refused %s", async (kind, status, reason) => {
		const gh = github();
		const d = deps(gh);
		expect(await advanceAfterSwitchSync(syncJob(kind), status, { pullRequestId: PR, mergeSha: MERGE }, d)).toEqual({
			kind: "switch_refused",
			reason,
		});
		expect(d.completeSwitchToGit).not.toHaveBeenCalled();
		expect(sentChecks(gh)).toEqual([expect.objectContaining({ conclusion: "neutral", head_sha: MERGE })]);
	});

	it("refuses when the installer can no longer edit the project", async () => {
		const d = deps(github(), { mayEdit: vi.fn(async () => false) });
		expect(await advanceAfterSwitchSync(syncJob(), "SUCCESS", { pullRequestId: PR, mergeSha: MERGE }, d)).toEqual({
			kind: "switch_refused",
			reason: "no_actor",
		});
		expect(d.completeSwitchToGit).not.toHaveBeenCalled();
	});

	it("flips nothing when the switch was cancelled or re-targeted since the plan", async () => {
		const gh = github();
		const d = deps(gh, { completeSwitchToGit: vi.fn(async () => "target_moved" as const) });
		expect(await advanceAfterSwitchSync(syncJob(), "SUCCESS", { pullRequestId: PR, mergeSha: MERGE }, d)).toEqual({ kind: "ignored" });
		expect(sentChecks(gh)).toEqual([]);
	});

	it("ignores a job of no live switch, or of another merge commit", async () => {
		const noProject = deps(github(), { projectOfSyncJob: vi.fn(async () => null) });
		expect(await advanceAfterSwitchSync(syncJob(), "SUCCESS", { pullRequestId: PR, mergeSha: MERGE }, noProject)).toEqual({ kind: "ignored" });
		const notLive = deps(github(), { loadSwitchMerge: vi.fn(async () => null) });
		expect(await advanceAfterSwitchSync(syncJob(), "SUCCESS", { pullRequestId: PR, mergeSha: MERGE }, notLive)).toEqual({ kind: "ignored" });
		const other = deps(github());
		expect(await advanceAfterSwitchSync(syncJob(), "SUCCESS", { pullRequestId: PR, mergeSha: "d".repeat(40) }, other)).toEqual({ kind: "ignored" });
		expect(other.completeSwitchToGit).not.toHaveBeenCalled();
	});
});

describe("the switch's rule and words", () => {
	it("flips only a plan with no change, no problem and no new environment", () => {
		expect(switchRefusalOf(null)).toBe("design_failed");
		expect(switchRefusalOf(readDesignFilePlanResult(planResult("no_change")))).toBeNull();
		expect(switchRefusalOf(readDesignFilePlanResult(planResult("change")))).toBe("plans_change");
	});

	it("renders every refusal in fixed words, and never a job's text", () => {
		for (const reason of SWITCH_REFUSALS) {
			const out = renderSyncCheck({ outcome: "switch_refused", reason });
			expect(out.conclusion).toBe("neutral");
			expect(out.summary).toMatch(/still managed in the console/);
		}
		expect(renderSyncCheck({ outcome: "switched" })).toEqual(expect.objectContaining({ conclusion: "success" }));
	});
});

describe("retry attempts in the sync key", () => {
	it("keeps attempt 0 as the three-part key and parses every attempt", () => {
		expect(syncJobKey(PR, MERGE)).toBe(`git-sync:${PR}:${MERGE}`);
		expect(syncJobKey(PR, MERGE, 3)).toBe(`git-sync:${PR}:${MERGE}:3`);
		expect(parseSyncJobKey(syncJobKey(PR, MERGE))).toEqual({ pullRequestId: PR, mergeSha: MERGE, attempt: 0 });
		expect(parseSyncJobKey(syncJobKey(PR, MERGE, 3))).toEqual({ pullRequestId: PR, mergeSha: MERGE, attempt: 3 });
	});

	it("refuses an attempt that is not a positive number without a leading zero", () => {
		for (const bad of ["0", "01", "-1", "x", ""]) {
			expect(parseSyncJobKey(`git-sync:${PR}:${MERGE}:${bad}`)).toBeNull();
		}
		expect(parseSyncJobKey(`git-sync:${PR}:${MERGE}:1:2`)).toBeNull();
	});
});
