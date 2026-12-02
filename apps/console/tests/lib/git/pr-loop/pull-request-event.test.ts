// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G5 (#6879): the `pull_request` handler, driven against a fake GitHub API at the fetch boundary
// and a recording store.
//   - A fork head concludes the check `neutral` and queues ZERO jobs; the design file is not read.
//   - A same-repository head that changes the design file opens the check `in_progress` and queues one
//     DESIGN_FILE plan job, with the file at the head and the values files it names.
//   - A head that leaves the design file as the base has it gets no check and no job.
//   - A repository with no git-managed project, or a project in another org, is left alone.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn(), withScope: vi.fn() }));

import type { Actor } from "@/lib/authz/types";
import { githubLoopHost } from "@/lib/git/pr-loop/github-host";
import { handlePullRequestEvent, type PullRequestEventDeps } from "@/lib/git/pr-loop/pull-request-event";
import type { WebhookContext } from "@/lib/git/webhooks/dispatch";
import { type FakeGitHub, fakeGitHub, TEST_APP } from "./fake-github";

const HEAD = "a".repeat(40);
const ORG = "org-a";
const REPO_ID = 4242;
const ACTOR: Actor = { userId: "installer", orgId: ORG, credential: "cli_session" };
const DESIGN = "project: shop\nenvironments:\n  - name: prod\n    addons:\n      - id: grafana\n        values_file: helm/grafana.yaml\n";

/** A `pull_request` delivery for org A's repository 4242, head in `headRepoId`. */
function ctx(action: string, headRepoId: number | null = REPO_ID): WebhookContext {
	return {
		delivery: {
			provider: "github",
			deliveryId: "d-1",
			event: "pull_request",
			action,
			installationId: "100",
			payload: {
				action,
				pull_request: {
					number: 7,
					state: "open",
					user: { id: 1, login: "dev" },
					head: { sha: HEAD, ref: "feature", repo: headRepoId === null ? null : { id: headRepoId } },
					base: { ref: "main", repo: { id: REPO_ID } },
				},
			},
		},
		registrationId: null,
		installation: { gitInstallationId: "gi-a", orgId: ORG, status: "active" },
		repository: { id: "repo-row", providerRepoId: String(REPO_ID), fullName: "acme/shop" },
	};
}

/** Recording dependencies over `gh`, with a git-managed project in `projectOrg`. */
function deps(gh: FakeGitHub, projectOrg: string | null = ORG) {
	const d = {
		findManagedProject: vi.fn(async () =>
			projectOrg === null ? null : { projectId: "proj-1", orgId: projectOrg, designBranch: "main", designPath: "infra/alethia.yaml" },
		),
		upsertPullRequest: vi.fn(async () => ({ id: "pr-row", checkRunId: null })),
		supersedeOtherHeads: vi.fn(async () => {}),
		recordCheckRun: vi.fn(async () => {}),
		loadApp: vi.fn(async () => TEST_APP),
		host: vi.fn(async () => githubLoopHost("https://api.github.test", "tok", gh.fetch)),
		loopActor: vi.fn(async (): Promise<Actor | null> => ACTOR),
		installedBy: vi.fn(async () => "installer"),
		enqueueDesignFilePlan: vi.fn(async () => ({ jobId: "job-1", created: true })),
	} satisfies PullRequestEventDeps;
	return d;
}

describe("pull_request handler", () => {
	it("concludes a fork's check neutral and queues no job", async () => {
		const gh = fakeGitHub();
		const d = deps(gh);
		await handlePullRequestEvent(ctx("opened", 999), d);
		expect(d.enqueueDesignFilePlan).not.toHaveBeenCalled();
		expect(gh.calls.some((c) => c.path.includes("/contents/"))).toBe(false);
		const [check] = gh.checks();
		expect(check).toMatchObject({ name: "Alethia plan", status: "completed", conclusion: "neutral", head_sha: HEAD });
		expect(d.upsertPullRequest).toHaveBeenCalledWith(expect.objectContaining({ isFork: true }));
	});

	it("treats a head whose repository is gone as a fork", async () => {
		const gh = fakeGitHub();
		const d = deps(gh);
		await handlePullRequestEvent(ctx("synchronize", null), d);
		expect(d.enqueueDesignFilePlan).not.toHaveBeenCalled();
		expect(gh.checks()[0]).toMatchObject({ conclusion: "neutral" });
	});

	it("opens the check and queues one design plan with the file and its values files", async () => {
		const gh = fakeGitHub({
			[HEAD]: {
				"infra/alethia.yaml": { sha: "b".repeat(40), content: DESIGN },
				"infra/helm/grafana.yaml": { sha: "c".repeat(40), content: "replicas: 2\n" },
			},
			main: { "infra/alethia.yaml": { sha: "d".repeat(40), content: "project: shop\n" } },
		});
		const d = deps(gh);
		await handlePullRequestEvent(ctx("opened"), d);
		expect(gh.checks()).toEqual([expect.objectContaining({ status: "in_progress", head_sha: HEAD, external_id: "pr-row" })]);
		expect(d.recordCheckRun).toHaveBeenCalledWith("pr-row", HEAD, "9001");
		expect(d.enqueueDesignFilePlan).toHaveBeenCalledOnce();
		expect(d.enqueueDesignFilePlan).toHaveBeenCalledWith(ACTOR, {
			projectId: "proj-1",
			pullRequestId: "pr-row",
			headSha: HEAD,
			content: DESIGN,
			valuesFiles: { "helm/grafana.yaml": "replicas: 2\n" },
		});
	});

	it("leaves the check alone for a head whose design plan is already queued", async () => {
		const gh = fakeGitHub({ [HEAD]: { "infra/alethia.yaml": { sha: "b".repeat(40), content: "project: shop\n" } } });
		const d = deps(gh);
		d.enqueueDesignFilePlan.mockResolvedValue({ jobId: "job-1", created: false });
		await handlePullRequestEvent(ctx("edited"), d);
		expect(d.enqueueDesignFilePlan).toHaveBeenCalledOnce();
		expect(gh.checks()).toEqual([]);
	});

	it("does nothing more for a head that leaves the design file as the base has it", async () => {
		const same = { sha: "b".repeat(40), content: DESIGN };
		const gh = fakeGitHub({ [HEAD]: { "infra/alethia.yaml": same }, main: { "infra/alethia.yaml": same } });
		const d = deps(gh);
		await handlePullRequestEvent(ctx("synchronize"), d);
		expect(gh.checks()).toEqual([]);
		expect(d.enqueueDesignFilePlan).not.toHaveBeenCalled();
		expect(d.supersedeOtherHeads).toHaveBeenCalledWith("pr-row", HEAD);
	});

	it("says the installation needs attention when its installer can no longer plan", async () => {
		const gh = fakeGitHub({ [HEAD]: { "infra/alethia.yaml": { sha: "b".repeat(40), content: DESIGN } } });
		const d = deps(gh);
		d.loopActor.mockResolvedValue(null);
		await handlePullRequestEvent(ctx("opened"), d);
		expect(d.enqueueDesignFilePlan).not.toHaveBeenCalled();
		expect(gh.checks()[0]).toMatchObject({ status: "completed", conclusion: "action_required" });
	});

	it("leaves a repository with no git-managed project, or one in another org, alone", async () => {
		for (const org of [null, "org-b"]) {
			const gh = fakeGitHub();
			const d = deps(gh, org);
			await handlePullRequestEvent(ctx("opened"), d);
			expect(d.upsertPullRequest).not.toHaveBeenCalled();
			expect(gh.calls).toEqual([]);
		}
	});

	it("records a close without planning", async () => {
		const gh = fakeGitHub();
		const d = deps(gh);
		await handlePullRequestEvent(ctx("closed"), d);
		expect(d.upsertPullRequest).toHaveBeenCalledWith(expect.objectContaining({ state: "closed" }));
		expect(gh.calls).toEqual([]);
		expect(d.enqueueDesignFilePlan).not.toHaveBeenCalled();
	});
});

// #8485: a closed pull request into a branch no git-managed project reads may be the proposal of a
// ui → git switch. The handler hands exactly that case to management mode and nothing else.
describe("pull_request handler: a switch's proposal", () => {
	it("hands a closed pull request with no git-managed project to the switch, with its org", async () => {
		const gh = fakeGitHub();
		const onSwitchPullRequestClosed = vi.fn(async () => {});
		const d = { ...deps(gh, null), onSwitchPullRequestClosed };
		await handlePullRequestEvent(ctx("closed"), d);
		expect(onSwitchPullRequestClosed).toHaveBeenCalledWith(
			expect.objectContaining({ repoRowId: "repo-row", number: 7, headRef: "feature", baseRef: "main", state: "closed" }),
			ORG,
		);
		expect(d.upsertPullRequest).not.toHaveBeenCalled();
		expect(gh.calls).toEqual([]);
	});

	it("does not hand it an open pull request, or one a git-managed project reads, in any org", async () => {
		for (const [action, org] of [
			["opened", null],
			["closed", ORG],
			["closed", "org-b"],
		] as const) {
			const onSwitchPullRequestClosed = vi.fn(async () => {});
			const d = { ...deps(fakeGitHub(), org), onSwitchPullRequestClosed };
			await handlePullRequestEvent(ctx(action), d);
			expect(onSwitchPullRequestClosed).not.toHaveBeenCalled();
		}
	});
});
