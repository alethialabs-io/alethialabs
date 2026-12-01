// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G9 (#6883): the change pull request, against a fake GitHub API.
//   - Starting: a UI-managed, unsynced or empty project is refused by name; the staged rows are laid
//     over the stored design and rendered in ONE DESIGN_FILE render job per staged state; a failed
//     attempt is retried under a new key; a kind the file cannot hold is refused by name.
//   - The render's end commits the file to `alethia/change-<project>-<synced sha>` and opens ONE pull
//     request; a second edit updates the same pull request.
//   - A design branch whose file is not the one the design was synced from is never written: the
//     outcome is `base_moved`, and so is a sync that happened after the render was asked for.
//   - A failed render records `render_failed`; a job that is not a change render records nothing.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn(), withScope: vi.fn() }));

import type { Actor } from "@/lib/authz/types";
import { githubChangeHost } from "@/lib/git/change-conflict/branch";
import { advanceAfterChangeRender, type ChangeEndDeps, type ChangeStartDeps, startChangePullRequest } from "@/lib/git/change-pr/change-pr";
import { changeBranch, changeJobKey, parseChangeJobKey } from "@/lib/git/change-pr/keys";
import { readChangeOutcome } from "@/lib/git/change-pr/outcome";
import { proposalJobKey } from "@/lib/git/pr-loop/job-keys";
import type { DesignFileInputs } from "@/lib/jobs/design-file-snapshot";
import { type FakeGitHub, fakeGitHub, TEST_APP } from "../pr-loop/fake-github";

const PROJECT = "5e0c7f5e-1f4a-4c55-9a51-6f5b2c0e9d33";
const ENV = "11111111-1111-4111-8111-111111111111";
const SYNCED = "a".repeat(40);
const BRANCH_HEAD = "c".repeat(40);
const DIGEST = "d".repeat(32);
const SYNCED_FILE = "project: shop\nenvironments:\n  - name: prod\n";
const RENDERED = "project: shop\nenvironments:\n  - name: prod\n    components:\n      databases:\n        - name: orders\n";
const ACTOR: Actor = { userId: "u1", orgId: "o1", credential: "session" };

/** The frozen reads of a one-environment project with no components. */
function inputs(): DesignFileInputs {
	const environments = [{ id: ENV, name: "prod", is_default: true }];
	return {
		project_id: PROJECT,
		configurations: [],
		project_settings: { id: PROJECT, project_name: "shop", region: "r", iac_version: "1", cloud_identity_id: null, cloud_provider: null },
		cloud_identities: [],
		component_schema: {},
		addon_catalog: {},
		provider_config_keys: {},
		environments,
		environment_reads: {
			[ENV]: { components: [], addons: { environment: "prod", addons: [] }, byo_charts: { environment: "prod", charts: [] }, iac_source: null },
		},
	};
}

/** Recording start dependencies; `over` replaces the implementation of any of them. */
function startDeps(over: Partial<ChangeStartDeps> = {}) {
	return {
		readStartTarget: vi.fn<ChangeStartDeps["readStartTarget"]>(over.readStartTarget ?? (async () => ({ lastSyncedSha: SYNCED }))),
		readStagedRows: vi.fn<ChangeStartDeps["readStagedRows"]>(
			over.readStagedRows ??
				(async () => [{ environment_id: ENV, component_type: "database", op: "CREATE", payload: { name: "orders", engine: "postgres" } }]),
		),
		readInputs: vi.fn<ChangeStartDeps["readInputs"]>(over.readInputs ?? (async () => inputs())),
		pack: vi.fn<ChangeStartDeps["pack"]>(over.pack ?? (async (i) => ({ design_file: { mode: "render", payload: { inputs: i } } }))),
		latestAttempt: vi.fn<ChangeStartDeps["latestAttempt"]>(over.latestAttempt ?? (async () => null)),
		insertJob: vi.fn<ChangeStartDeps["insertJob"]>(over.insertJob ?? (async () => ({ jobId: "job-1", created: true }))),
		readOpenChange: vi.fn<ChangeStartDeps["readOpenChange"]>(over.readOpenChange ?? (async () => ({ inFlight: false, newestBaseSha: null, open: null }))),
	} satisfies ChangeStartDeps;
}

describe("starting a change pull request", () => {
	it("refuses a project that is not git-managed, not synced or has nothing staged, by name", async () => {
		for (const reason of ["not_git_managed", "not_synced", "repository_not_available", "not_found"] as const) {
			const d = startDeps({ readStartTarget: async () => reason });
			expect(await startChangePullRequest(ACTOR, PROJECT, 1, d)).toEqual({ ok: false, reason });
			expect(d.insertJob).not.toHaveBeenCalled();
		}
		const empty = startDeps({ readStagedRows: async () => [] });
		expect(await startChangePullRequest(ACTOR, PROJECT, 1, empty)).toEqual({ ok: false, reason: "nothing_staged" });
		expect(empty.insertJob).not.toHaveBeenCalled();
	});

	it("renders the stored design with the staged rows laid over it, in one keyed render job", async () => {
		const d = startDeps();
		const started = await startChangePullRequest(ACTOR, PROJECT, 1, d);
		expect(started).toEqual({ ok: true, jobId: "job-1", branch: changeBranch(PROJECT, SYNCED), created: true });
		const packed = d.pack.mock.calls[0]?.[0];
		expect(packed?.environment_reads[ENV]?.components).toEqual([
			expect.objectContaining({ kind: "databases", name: "orders", config: { engine: "postgres" } }),
		]);
		const key = d.insertJob.mock.calls[0]?.[3];
		expect(parseChangeJobKey(key)).toMatchObject({ projectId: PROJECT, baseSha: SYNCED });
	});

	it("answers with the attempt in flight for the same staged state, and retries a failed one under a new key", async () => {
		const inFlight = startDeps({ latestAttempt: async () => ({ jobId: "job-0", status: "QUEUED", outcome: null }) });
		expect(await startChangePullRequest(ACTOR, PROJECT, 1, inFlight)).toMatchObject({ ok: true, jobId: "job-0", created: false });
		expect(inFlight.insertJob).not.toHaveBeenCalled();

		const failed = startDeps({ latestAttempt: async () => ({ jobId: "job-0", status: "FAILED", outcome: null }) });
		expect(await startChangePullRequest(ACTOR, PROJECT, 42, failed)).toMatchObject({ ok: true, jobId: "job-1" });
		const retryKey = failed.insertJob.mock.calls[0]?.[3];
		expect(retryKey).toMatch(/:42$/);
		expect(parseChangeJobKey(retryKey)).toMatchObject({ projectId: PROJECT, baseSha: SYNCED });

		const refusedEnd = startDeps({
			latestAttempt: async () => ({
				jobId: "job-0",
				status: "SUCCESS",
				outcome: { status: "refused", reason: "github_unavailable", conflict: "none" },
			}),
		});
		await startChangePullRequest(ACTOR, PROJECT, 43, refusedEnd);
		expect(refusedEnd.insertJob).toHaveBeenCalledOnce();
	});

	it("refuses a staged kind the design file has no section for, naming it", async () => {
		const d = startDeps({
			readStagedRows: async () => [{ environment_id: ENV, component_type: "service", op: "CREATE", payload: { name: "api" } }],
		});
		expect(await startChangePullRequest(ACTOR, PROJECT, 1, d)).toEqual({
			ok: false,
			reason: "unsupported_component",
			kinds: ["service"],
		});
		expect(d.insertJob).not.toHaveBeenCalled();
	});
});

/** A change render's end. */
function renderJob(key = changeJobKey(PROJECT, SYNCED, DIGEST)) {
	return {
		job_type: "DESIGN_FILE",
		idempotency_key: key,
		execution_metadata: { design_file_result: { mode: "render", project: "shop", file: RENDERED, notes: [] } },
	};
}

/** Recording end dependencies over `gh`. */
function endDeps(gh: FakeGitHub, lastSyncedSha: string = SYNCED) {
	return {
		readChangeTarget: vi.fn(async () => ({
			orgId: "o1",
			projectName: "shop",
			branch: "main",
			path: "alethia.yaml",
			lastSyncedSha,
			repoRowId: "repo-row",
			repo: { installationId: "100", repositoryId: "4242", owner: "acme", name: "shop" },
			registrationId: null,
		})),
		loadApp: vi.fn(async () => TEST_APP),
		host: vi.fn(async () => githubChangeHost("https://api.github.test", "tok", gh.fetch)),
		upsertPullRequest: vi.fn(async () => ({ id: "pr-row", checkRunId: null })),
		recordOutcome: vi.fn(async () => undefined),
		readOpenChange: vi.fn<ChangeEndDeps["readOpenChange"]>(async () => ({ inFlight: false, newestBaseSha: null, open: null })),
	} satisfies ChangeEndDeps;
}

/** A repository whose design branch `main` holds `mainFile` and whose synced commit holds the synced file. */
function repo(mainBlob = "blob-synced") {
	return fakeGitHub(
		{
			[SYNCED]: { "alethia.yaml": { sha: "blob-synced", content: SYNCED_FILE } },
			[BRANCH_HEAD]: { "alethia.yaml": { sha: mainBlob, content: SYNCED_FILE } },
			main: { "alethia.yaml": { sha: mainBlob, content: SYNCED_FILE } },
		},
		{ main: BRANCH_HEAD },
	);
}

describe("the render's end", () => {
	it("commits the rendered file to the change branch and opens one pull request; a second edit updates it", async () => {
		const gh = repo();
		const d = endDeps(gh);
		const outcome = await advanceAfterChangeRender("job-1", renderJob(), "SUCCESS", d);
		const branch = changeBranch(PROJECT, SYNCED);
		expect(outcome).toEqual({
			status: "opened",
			number: 1,
			url: "https://github.test/pull/1",
			branch,
			head_sha: expect.any(String),
			created: true,
			conflict: "none",
			target: { repo_row_id: "repo-row", branch: "main", path: "alethia.yaml" },
		});
		const put = gh.calls.find((c) => c.method === "PUT");
		expect(put?.body).toMatchObject({ branch });
		expect(Buffer.from(String(put?.body?.content), "base64").toString("utf8")).toBe(RENDERED);
		expect(d.upsertPullRequest).toHaveBeenCalledWith(
			expect.objectContaining({ number: 1, headRef: branch, baseRef: "main", isFork: false }),
		);
		expect(d.recordOutcome).toHaveBeenCalledWith("job-1", outcome);

		// A second edit: another render of the same synced design → the same branch, the same pull request.
		if (outcome?.status !== "opened") throw new Error("expected an opened outcome");
		d.readOpenChange.mockResolvedValue({
			inFlight: false,
			newestBaseSha: SYNCED,
			open: { jobId: "job-1", userId: "u1", baseSha: SYNCED, target: { repoRowId: "repo-row", branch: "main", path: "alethia.yaml" }, outcome },
		});
		const again = await advanceAfterChangeRender("job-2", renderJob(changeJobKey(PROJECT, SYNCED, "e".repeat(32))), "SUCCESS", d);
		expect(again).toMatchObject({ status: "opened", number: 1, created: false });
		expect(gh.calls.filter((c) => c.method === "POST" && c.path.endsWith("/pulls"))).toHaveLength(1);
		expect(gh.calls.some((c) => c.method === "PATCH" && c.path.endsWith("/pulls/1"))).toBe(true);
	});

	it("never overwrites a design file it did not render from: a moved base is `base_moved`, nothing written", async () => {
		const gh = repo("blob-someone-elses-push");
		const d = endDeps(gh);
		const outcome = await advanceAfterChangeRender("job-1", renderJob(), "SUCCESS", d);
		expect(outcome).toEqual({ status: "refused", reason: "base_moved", conflict: "base_moved" });
		expect(gh.calls.some((c) => c.method === "PUT")).toBe(false);
		expect(gh.calls.some((c) => c.method === "POST" && c.path.endsWith("/pulls"))).toBe(false);
		expect(d.upsertPullRequest).not.toHaveBeenCalled();
		expect(d.recordOutcome).toHaveBeenCalledWith("job-1", outcome);
	});

	it("refuses with `base_moved` when the project synced after the render was asked for, without calling GitHub", async () => {
		const gh = repo();
		const d = endDeps(gh, "b".repeat(40));
		expect(await advanceAfterChangeRender("job-1", renderJob(), "SUCCESS", d)).toEqual({
			status: "refused",
			reason: "base_moved",
			conflict: "base_moved",
		});
		expect(gh.calls).toEqual([]);
	});

	it("records a failed render, and ignores a job that is not a change render", async () => {
		const gh = repo();
		const d = endDeps(gh);
		expect(await advanceAfterChangeRender("job-1", renderJob(), "FAILED", d)).toEqual({
			status: "refused",
			reason: "render_failed",
			conflict: "none",
		});
		expect(await advanceAfterChangeRender("job-2", { ...renderJob(), idempotency_key: proposalJobKey(PROJECT, 1) }, "SUCCESS", d)).toBeNull();
		expect(await advanceAfterChangeRender("job-3", { ...renderJob(), job_type: "PLAN" }, "SUCCESS", d)).toBeNull();
		expect(d.recordOutcome).toHaveBeenCalledOnce();
		expect(gh.calls).toEqual([]);
	});

	it("reads back a recorded outcome, and nothing else", () => {
		const outcome = { status: "refused", reason: "base_moved", conflict: "base_moved" };
		expect(readChangeOutcome({ change_pull_request: outcome })).toEqual(outcome);
		expect(readChangeOutcome({ change_pull_request: { status: "opened" } })).toBeNull();
		expect(readChangeOutcome({ design_file_result: {} })).toBeNull();
		expect(readChangeOutcome(null)).toBeNull();
	});
});

describe("change keys", () => {
	it("round-trip, and refuse anything that is not one", () => {
		expect(parseChangeJobKey(changeJobKey(PROJECT, SYNCED, DIGEST))).toEqual({ projectId: PROJECT, baseSha: SYNCED, digest: DIGEST });
		expect(parseChangeJobKey(changeJobKey(PROJECT, SYNCED, DIGEST, 7))).toEqual({ projectId: PROJECT, baseSha: SYNCED, digest: DIGEST });
		for (const bad of [
			null,
			"",
			proposalJobKey(PROJECT, 1),
			`git-change:${PROJECT}:${SYNCED}`,
			`git-change:${PROJECT}:main:${DIGEST}`,
			`git-change:not-a-uuid:${SYNCED}:${DIGEST}`,
			`git-change:${PROJECT}:${SYNCED}:${DIGEST}:x`,
		]) {
			expect(parseChangeJobKey(bad)).toBeNull();
		}
		expect(changeBranch(PROJECT, SYNCED)).toBe(`alethia/change-5e0c7f5e-${"a".repeat(12)}`);
	});
});
