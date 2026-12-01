// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G5 (#6879): the proposal pull request, against a fake GitHub API.
//   - A succeeded render commits the rendered file to `alethia/proposal-<project>` and opens ONE pull
//     request into the design branch, recorded as kind `proposal`.
//   - Proposing again updates the same pull request instead of opening a second.
//   - A design branch that already holds the file is not overwritten: the precondition refuses.
//   - A failed render, or a job that is not a proposal, opens nothing.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn() }));

import { githubProposeHost } from "@/lib/git/pr-loop/github-host";
import { proposalJobKey } from "@/lib/git/pr-loop/job-keys";
import {
	advanceAfterProposalRender,
	designTargetSchema,
	type ProposalDeps,
	proposalBranch,
} from "@/lib/git/pr-loop/proposal";
import { type FakeGitHub, fakeGitHub, TEST_APP } from "./fake-github";

const PROJECT = "5e0c7f5e-1f4a-4c55-9a51-6f5b2c0e9d33";
const BASE_COMMIT = "f".repeat(40);
const FILE = "project: shop\nenvironments:\n  - name: prod\n";

/** A render job's end. */
function renderJob(status: "SUCCESS" | "FAILED" = "SUCCESS") {
	return {
		job: {
			job_type: "DESIGN_FILE",
			idempotency_key: proposalJobKey(PROJECT, 1),
			execution_metadata: { design_file_result: { mode: "render", project: "shop", file: FILE, notes: [] } },
		},
		status,
	};
}

/** Recording dependencies over `gh`. */
function deps(gh: FakeGitHub) {
	return {
		readProposalTarget: vi.fn(async () => ({
			projectId: PROJECT,
			projectName: "shop",
			branch: "main",
			path: "alethia.yaml",
			repoRowId: "repo-row",
			repo: { installationId: "100", repositoryId: "4242", owner: "acme", name: "shop" },
			registrationId: null,
		})),
		loadApp: vi.fn(async () => TEST_APP),
		host: vi.fn(async () => githubProposeHost("https://api.github.test", "tok", gh.fetch)),
		upsertPullRequest: vi.fn(async () => ({ id: "pr-row", checkRunId: null })),
	} satisfies ProposalDeps;
}

describe("proposal pull request", () => {
	it("commits the rendered file to the proposal branch and opens one pull request", async () => {
		const gh = fakeGitHub({ [BASE_COMMIT]: {} }, { main: BASE_COMMIT });
		const d = deps(gh);
		const { job, status } = renderJob();
		expect(await advanceAfterProposalRender(job, status, d)).toBe(1);
		const put = gh.calls.find((c) => c.method === "PUT");
		expect(put?.body).toMatchObject({ branch: proposalBranch(PROJECT) });
		expect(Buffer.from(String(put?.body?.content), "base64").toString("utf8")).toBe(FILE);
		expect(gh.calls.filter((c) => c.method === "POST" && c.path.endsWith("/pulls"))).toHaveLength(1);
		expect(d.upsertPullRequest).toHaveBeenCalledWith(
			expect.objectContaining({ number: 1, headRef: proposalBranch(PROJECT), baseRef: "main", isFork: false }),
		);

		// Again: the same branch, the same pull request, updated.
		expect(await advanceAfterProposalRender(job, status, d)).toBe(1);
		expect(gh.calls.filter((c) => c.method === "POST" && c.path.endsWith("/pulls"))).toHaveLength(1);
		expect(gh.calls.some((c) => c.method === "PATCH" && c.path.endsWith("/pulls/1"))).toBe(true);
	});

	it("does not overwrite a design file the base branch already has", async () => {
		const gh = fakeGitHub({ main: { "alethia.yaml": { sha: "a".repeat(40), content: "project: other\n" } } }, { main: BASE_COMMIT });
		const d = deps(gh);
		const { job, status } = renderJob();
		expect(await advanceAfterProposalRender(job, status, d)).toBeNull();
		expect(gh.calls.some((c) => c.method === "PUT")).toBe(false);
		expect(d.upsertPullRequest).not.toHaveBeenCalled();
	});

	it("opens nothing for a failed render or a job that is not a proposal", async () => {
		const gh = fakeGitHub({}, { main: BASE_COMMIT });
		const d = deps(gh);
		const failed = renderJob("FAILED");
		expect(await advanceAfterProposalRender(failed.job, failed.status, d)).toBeNull();
		const other = renderJob();
		expect(
			await advanceAfterProposalRender({ ...other.job, idempotency_key: "f".repeat(64) }, "SUCCESS", d),
		).toBeNull();
		expect(gh.calls).toEqual([]);
	});
});

describe("design target", () => {
	it("accepts a plain branch and YAML path, and refuses anything that could climb or inject", () => {
		const repoRowId = "6e0c7f5e-1f4a-4c55-9a51-6f5b2c0e9d44";
		expect(designTargetSchema.safeParse({ repoRowId, branch: "main", path: "infra/alethia.yaml" }).success).toBe(true);
		for (const bad of [
			{ repoRowId, branch: "main", path: "../alethia.yaml" },
			{ repoRowId, branch: "main", path: "/alethia.yaml" },
			{ repoRowId, branch: "main", path: "alethia.json" },
			{ repoRowId, branch: "a..b", path: "alethia.yaml" },
			{ repoRowId, branch: "-x", path: "alethia.yaml" },
			{ repoRowId: "nope", branch: "main", path: "alethia.yaml" },
		]) {
			expect(designTargetSchema.safeParse(bad).success).toBe(false);
		}
	});
});
