// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G12 (#6887): the change-PR writer's `rescan` kind.
//   - A re-scan render is keyed `git-rescan:…` and commits to `alethia/rescan-<project>`; a change
//     render keeps `git-change:…` and `alethia/change-…`. Neither parser reads the other's key as its
//     own, so both pull requests can be open at once.
//   - A re-scan is not stopped by the person's open change pull request, and never writes its branch.
//   - Before a re-scan commits, its branch is moved onto the design branch's head — so an earlier
//     re-scan's commits never stack under the new file — and a branch GitHub does not have yet is
//     created by the commit.
//   - The loop records a re-scan pull request as kind `change`, so it is planned like one.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn(), withScope: vi.fn() }));

import type { Actor } from "@/lib/authz/types";
import { githubChangeHost } from "@/lib/git/change-conflict/branch";
import { advanceAfterChangeRender, type ChangeEndDeps, type ChangeStartDeps, startChangePullRequest } from "@/lib/git/change-pr/change-pr";
import {
	changeBranch,
	changeJobKey,
	changeJobKeyProjectPrefix,
	parseChangeJobKey,
	parseChangeJobKeyOfAnyKind,
	rescanBranch,
} from "@/lib/git/change-pr/keys";
import { kindForHeadRef } from "@/lib/git/pr-loop/store";
import type { DesignFileInputs } from "@/lib/jobs/design-file-snapshot";
import { type FakeGitHub, fakeGitHub, TEST_APP } from "../pr-loop/fake-github";

const PROJECT = "5e0c7f5e-1f4a-4c55-9a51-6f5b2c0e9d13";
const ENV = "11111111-1111-4111-8111-111111111111";
const SYNCED = "a".repeat(40);
const BRANCH_HEAD = "c".repeat(40);
const DIGEST = "d".repeat(32);
const SYNCED_FILE = "project: shop\n";
const RENDERED = "project: shop\nenvironments:\n  - name: prod\n";
const ACTOR: Actor = { userId: "u1", orgId: "o1", credential: "cli_session" };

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

/** Start deps whose staged rows are a re-scan's proposal, with the person's change pull request in conflict. */
function startDeps(): ChangeStartDeps & { insertJob: ReturnType<typeof vi.fn<ChangeStartDeps["insertJob"]>> } {
	return {
		readStartTarget: vi.fn(async () => ({ lastSyncedSha: SYNCED })),
		readStagedRows: vi.fn(async () => [{ environment_id: null, component_type: "cache", op: "CREATE" as const, payload: { name: "sessions", engine: "redis" } }]),
		readInputs: vi.fn(async () => inputs()),
		pack: vi.fn(async (i: DesignFileInputs) => ({ design_file: { mode: "render", payload: { inputs: i } } })),
		latestAttempt: vi.fn(async () => null),
		insertJob: vi.fn<ChangeStartDeps["insertJob"]>(async () => ({ jobId: "job-r", created: true })),
		readOpenChange: vi.fn(async () => ({
			inFlight: false,
			newestBaseSha: SYNCED,
			open: {
				jobId: "job-c",
				userId: "u1",
				baseSha: SYNCED,
				target: { repoRowId: "repo-row", branch: "main", path: "alethia.yaml" },
				outcome: {
					status: "opened" as const,
					number: 7,
					url: "u",
					branch: changeBranch(PROJECT, SYNCED),
					head_sha: "h",
					created: true,
					conflict: "target_moved" as const,
					moved: ["branch" as const],
				},
			},
		})),
	};
}

/** `gh` with `PATCH /git/refs/heads/<branch>` — the change host's forced move — served on top. */
function withRefMoves(gh: FakeGitHub, heads: Map<string, string>): FakeGitHub & { moved: string[] } {
	const moved: string[] = [];
	return {
		...gh,
		moved,
		async fetch(input, init) {
			const url = new URL(input);
			const m = url.pathname.match(/\/git\/refs\/heads\/(.+)$/);
			if ((init.method ?? "GET") === "PATCH" && m) {
				const branch = m[1].split("/").map(decodeURIComponent).join("/");
				if (!heads.has(branch)) return Response.json({ message: "Reference does not exist" }, { status: 422 });
				const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
				moved.push(branch);
				// The branch now holds what the design branch holds.
				gh.files.set(branch, new Map(gh.files.get("main") ?? []));
				return Response.json({ object: { sha: String(body.sha) } });
			}
			return gh.fetch(input, init);
		},
	};
}

/** A repository whose design branch holds the synced file; `extra` adds branches that already exist. */
function repo(extra: Record<string, Record<string, { sha: string; content: string }>> = {}) {
	return fakeGitHub(
		{
			[SYNCED]: { "alethia.yaml": { sha: "blob-synced", content: SYNCED_FILE } },
			[BRANCH_HEAD]: { "alethia.yaml": { sha: "blob-synced", content: SYNCED_FILE } },
			main: { "alethia.yaml": { sha: "blob-synced", content: SYNCED_FILE } },
			...extra,
		},
		{ main: BRANCH_HEAD, ...Object.fromEntries(Object.keys(extra).map((b) => [b, "f".repeat(40)])) },
	);
}

/** End deps over `gh`; the person's change pull request is open on the same target. */
function endDeps(gh: FakeGitHub): ChangeEndDeps {
	return {
		readChangeTarget: vi.fn(async () => ({
			orgId: "o1",
			projectName: "shop",
			branch: "main",
			path: "alethia.yaml",
			lastSyncedSha: SYNCED,
			repoRowId: "repo-row",
			repo: { installationId: "100", repositoryId: "4242", owner: "acme", name: "shop" },
			registrationId: null,
		})),
		loadApp: vi.fn(async () => TEST_APP),
		host: vi.fn(async () => githubChangeHost("https://api.github.test", "tok", gh.fetch)),
		upsertPullRequest: vi.fn(async () => ({ id: "pr-row", checkRunId: null })),
		recordOutcome: vi.fn(async () => undefined),
		readOpenChange: vi.fn(async () => ({ inFlight: false, newestBaseSha: null, open: null })),
	};
}

/** A re-scan render's end. */
function renderJob(key = changeJobKey(PROJECT, SYNCED, DIGEST, undefined, "rescan")) {
	return {
		job_type: "DESIGN_FILE",
		idempotency_key: key,
		execution_metadata: { design_file_result: { mode: "render", project: "shop", file: RENDERED } },
	};
}

describe("re-scan keys and branch", () => {
	it("are their own namespace, and the change defaults are unchanged", () => {
		const rescanKey = changeJobKey(PROJECT, SYNCED, DIGEST, undefined, "rescan");
		expect(rescanKey).toBe(`git-rescan:${PROJECT}:${SYNCED}:${DIGEST}`);
		expect(changeJobKey(PROJECT, SYNCED, DIGEST)).toBe(`git-change:${PROJECT}:${SYNCED}:${DIGEST}`);
		expect(parseChangeJobKey(rescanKey)).toBeNull();
		expect(parseChangeJobKeyOfAnyKind(rescanKey)).toEqual({ projectId: PROJECT, baseSha: SYNCED, digest: DIGEST, kind: "rescan" });
		expect(parseChangeJobKeyOfAnyKind(changeJobKey(PROJECT, SYNCED, DIGEST, 3))).toMatchObject({ kind: "change" });
		expect(changeJobKeyProjectPrefix(PROJECT, "rescan")).toBe(`git-rescan:${PROJECT}:`);
		expect(rescanBranch(PROJECT)).toBe("alethia/rescan-5e0c7f5e");
		expect(changeBranch(PROJECT, SYNCED, "rescan")).toBe(rescanBranch(PROJECT));
		expect(changeBranch(PROJECT, SYNCED)).toBe(`alethia/change-5e0c7f5e-${"a".repeat(12)}`);
	});

	it("is recorded by the loop as a change pull request", () => {
		expect(kindForHeadRef(rescanBranch(PROJECT))).toBe("change");
		expect(kindForHeadRef(changeBranch(PROJECT, SYNCED))).toBe("change");
		expect(kindForHeadRef("alethia/proposal-5e0c7f5e")).toBe("proposal");
		expect(kindForHeadRef("feature/x")).toBe("external");
	});
});

describe("starting a re-scan", () => {
	it("is not stopped by the person's change pull request, and is keyed and branched as a re-scan", async () => {
		const d = startDeps();
		expect(await startChangePullRequest(ACTOR, PROJECT, 1, d, "rescan")).toEqual({
			ok: true,
			jobId: "job-r",
			branch: rescanBranch(PROJECT),
			created: true,
		});
		expect(d.readOpenChange).not.toHaveBeenCalled();
		expect(parseChangeJobKeyOfAnyKind(d.insertJob.mock.calls[0]?.[3])).toMatchObject({ kind: "rescan", baseSha: SYNCED });
		// The same deps as a change are refused by the conflict the person's pull request carries.
		expect(await startChangePullRequest(ACTOR, PROJECT, 1, startDeps())).toMatchObject({ ok: false, reason: "target_moved" });
	});
});

describe("a re-scan render's end", () => {
	it("creates the re-scan branch when GitHub has none, and opens its own pull request", async () => {
		const gh = withRefMoves(repo(), new Map());
		const d = endDeps(gh);
		const outcome = await advanceAfterChangeRender("job-r", renderJob(), "SUCCESS", d);
		expect(outcome).toMatchObject({ status: "opened", number: 1, branch: rescanBranch(PROJECT), created: true });
		expect(d.readOpenChange).not.toHaveBeenCalled();
		const pull = gh.calls.find((c) => c.method === "POST" && c.path.endsWith("/pulls"));
		expect(pull?.body).toMatchObject({ head: rescanBranch(PROJECT), base: "main", title: "Re-scan shop: update alethia.yaml" });
	});

	it("moves an existing re-scan branch onto the design branch's head before committing", async () => {
		const stale = { "alethia.yaml": { sha: "blob-old", content: "old" } };
		const gh = withRefMoves(repo({ [rescanBranch(PROJECT)]: stale }), new Map([[rescanBranch(PROJECT), "f".repeat(40)]]));
		const outcome = await advanceAfterChangeRender("job-r", renderJob(), "SUCCESS", endDeps(gh));
		expect(gh.moved).toEqual([rescanBranch(PROJECT)]);
		expect(outcome).toMatchObject({ status: "opened", branch: rescanBranch(PROJECT) });
		const put = gh.calls.find((c) => c.method === "PUT");
		expect(put?.body).toMatchObject({ branch: rescanBranch(PROJECT), sha: "blob-synced" });
	});

	it("refuses `base_moved` and writes nothing when the design branch moved past the synced file", async () => {
		const gh = withRefMoves(
			fakeGitHub(
				{
					[SYNCED]: { "alethia.yaml": { sha: "blob-synced", content: SYNCED_FILE } },
					main: { "alethia.yaml": { sha: "blob-someone-elses", content: "x" } },
				},
				{ main: BRANCH_HEAD },
			),
			new Map(),
		);
		expect(await advanceAfterChangeRender("job-r", renderJob(), "SUCCESS", endDeps(gh))).toMatchObject({ status: "refused", reason: "base_moved" });
		expect(gh.calls.some((c) => c.method === "PUT" || c.method === "PATCH")).toBe(false);
	});
});
