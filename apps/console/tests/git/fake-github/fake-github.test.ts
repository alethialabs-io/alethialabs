// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// THE FAKE GITHUB SPEAKS THE CONSOLE'S CONTRACT (GIT-G13, #6888). Each case drives a PRODUCTION GitHub
// host from lib/git/** against the fake — never the fake's own helpers alone — so a fake that drifts
// from what the console sends fails here before it makes a loop test pass on nothing:
//   - the App JWT and the token rule: a forged JWT is refused; a token is minted only within the
//     installation's grant and lists exactly what was asked; a token without the permission an
//     endpoint needs is refused the way GitHub refuses it;
//   - files, branches and pull requests: read at a ref, the proposal host's branch + commit + PR
//     upsert with its blob precondition, and a merge that lays the head's changes over the base;
//   - check runs, the sticky comment, Deployments and branch protection, through their hosts;
//   - a webhook delivery verifies under the console's own verifier, and a forged one does not.

import { describe, expect, it } from "vitest";
import { mintPullRequestLoopToken } from "@/lib/git/github-app/app-client";
import { githubChangeHost } from "@/lib/git/change-conflict/branch";
import { githubDeploymentHost } from "@/lib/git/deployments/github-deployments-host";
import { githubCommentHost } from "@/lib/git/pr-comment/github-comment-host";
import { githubLoopHost, githubProposeHost } from "@/lib/git/pr-loop/github-host";
import type { GitRepoRef } from "@/lib/git/provider/git-provider";
import { githubSyncHost } from "@/lib/git/sync/host";
import { verifyGitHubWebhook } from "@/lib/git/webhooks/verify";
import {
	checkBodies,
	fakeAppCredentials,
	fakeGitHub,
	gitBlobSha,
	githubUser,
	pullRequestDelivery,
	recordedCalls,
	webhookRequest,
} from "./index";

const DESIGN = "project: shop\nenvironments:\n  - name: production\n";
const ALICE = githubUser(501, "alice");

/** A fake with one repository `acme/shop` holding `alethia.yaml` on a protected `main`. */
function setup() {
	const app = fakeAppCredentials();
	const fake = fakeGitHub(app);
	const repo = fake.addRepository({ id: 4242, owner: "acme", name: "shop", files: { "alethia.yaml": DESIGN }, protectedBranches: ["main"] });
	const ref: GitRepoRef = { installationId: String(fake.installationId), repositoryId: String(repo.id), owner: "acme", name: "shop" };
	return { app, fake, repo, ref };
}

/** A minted token of `access` for the test repository; fails the test when the mint is refused. */
async function token(s: ReturnType<typeof setup>, access: "check" | "propose" | "comment" | "deploy"): Promise<string> {
	const minted = await mintPullRequestLoopToken(
		s.app,
		{ installationId: s.ref.installationId, repositoryId: s.ref.repositoryId, access },
		s.fake.fetch,
	);
	if (!minted.ok) throw new Error(`mint refused: ${minted.reason}`);
	return minted.value.token;
}

describe("the App JWT and the token rule", () => {
	it("mints a token for one repository with exactly the permissions asked", async () => {
		const s = setup();
		await token(s, "check");
		const mint = s.fake.requests.find((r) => r.path.endsWith("/access_tokens"));
		expect(mint).toMatchObject({ method: "POST", auth: "app", status: 201 });
		expect(mint?.body).toEqual({ permissions: { contents: "read", checks: "write", metadata: "read" }, repository_ids: [4242] });
	});

	it("refuses an App JWT signed by another key", async () => {
		const s = setup();
		const other = fakeAppCredentials({ privateKey: (await import("node:crypto")).generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey });
		const minted = await mintPullRequestLoopToken(other, { installationId: s.ref.installationId, repositoryId: "4242", access: "check" }, s.fake.fetch);
		expect(minted).toMatchObject({ ok: false, reason: "permission_denied" });
	});

	it("refuses a permission the installation was not granted", async () => {
		const app = fakeAppCredentials();
		const fake = fakeGitHub(app, { installationPermissions: { metadata: "read", contents: "read", checks: "write" } });
		fake.addRepository({ id: 4242, owner: "acme", name: "shop" });
		const minted = await mintPullRequestLoopToken(app, { installationId: String(fake.installationId), repositoryId: "4242", access: "propose" }, fake.fetch);
		expect(minted).toMatchObject({ ok: false, reason: "conflict" });
	});

	it("refuses a repository call the token's permissions do not cover", async () => {
		const s = setup();
		// A check token (contents: read) cannot commit, so the proposal path cannot run on it.
		const host = githubProposeHost(s.app.apiBaseUrl, await token(s, "check"), s.fake.fetch);
		const res = await host.openChangeRequest({
			repo: s.ref,
			baseBranch: "main",
			headBranch: "alethia/proposal-x",
			title: "t",
			body: "b",
			commitMessage: "m",
			files: [{ path: "alethia.yaml", content: "changed\n" }],
		});
		expect(res).toMatchObject({ ok: false, reason: "permission_denied" });
		expect(s.fake.head("acme/shop", "main")).toBe(s.repo.branches.get("main"));
		// A deploy token cannot read the repository's contents.
		const reader = githubLoopHost(s.app.apiBaseUrl, await token(s, "deploy"), s.fake.fetch);
		expect(await reader.readFile({ repo: s.ref, path: "alethia.yaml", ref: "main" })).toMatchObject({ ok: false, reason: "permission_denied" });
	});

	it("refuses an unknown token and a repository outside the token", async () => {
		const s = setup();
		s.fake.addRepository({ id: 5555, owner: "acme", name: "other", files: { "alethia.yaml": DESIGN } });
		const host = githubLoopHost(s.app.apiBaseUrl, await token(s, "check"), s.fake.fetch);
		const other = await host.readFile({ repo: { ...s.ref, repositoryId: "5555", name: "other" }, path: "alethia.yaml", ref: "main" });
		// GitHub answers 404 for a repository the token cannot see; the host reads that as "no file".
		expect(other).toEqual({ ok: true, value: null });
		const forged = githubLoopHost(s.app.apiBaseUrl, "ghs_forged", s.fake.fetch);
		expect(await forged.readFile({ repo: s.ref, path: "alethia.yaml", ref: "main" })).toMatchObject({ ok: false, reason: "permission_denied" });
	});
});

describe("files, branches and pull requests", () => {
	it("serves a file at a branch and at a commit, with its git blob id", async () => {
		const s = setup();
		const first = s.fake.head("acme/shop", "main");
		s.fake.commit("acme/shop", "main", { "alethia.yaml": "v2\n" });
		const host = githubLoopHost(s.app.apiBaseUrl, await token(s, "check"), s.fake.fetch);
		const atMain = await host.readFile({ repo: s.ref, path: "alethia.yaml", ref: "main" });
		const atFirst = await host.readFile({ repo: s.ref, path: "alethia.yaml", ref: first });
		expect(atMain).toMatchObject({ ok: true, value: { content: "v2\n", blobSha: gitBlobSha("v2\n") } });
		expect(atFirst).toMatchObject({ ok: true, value: { content: DESIGN, blobSha: gitBlobSha(DESIGN) } });
		expect(await host.readFile({ repo: s.ref, path: "missing.yaml", ref: "main" })).toEqual({ ok: true, value: null });
	});

	it("opens a pull request through the proposal host, then updates the same one", async () => {
		const s = setup();
		const host = githubProposeHost(s.app.apiBaseUrl, await token(s, "propose"), s.fake.fetch);
		const input = {
			repo: s.ref,
			baseBranch: "main",
			headBranch: "alethia/proposal-1",
			title: "Propose",
			body: "body",
			commitMessage: "chore: propose",
			files: [{ path: "alethia.yaml", content: "v2\n", expectedBlobSha: gitBlobSha(DESIGN) }],
		};
		const opened = await host.openChangeRequest(input);
		expect(opened).toMatchObject({ ok: true, value: { number: 1, created: true } });
		expect(s.fake.fileAt("acme/shop", "alethia/proposal-1", "alethia.yaml")).toBe("v2\n");
		const again = await host.openChangeRequest({ ...input, title: "Propose again", files: [{ path: "alethia.yaml", content: "v3\n", expectedBlobSha: gitBlobSha(DESIGN) }] });
		expect(again).toMatchObject({ ok: true, value: { number: 1, created: false } });
		expect(s.fake.openPulls("acme/shop")).toHaveLength(1);
		expect(s.fake.pull("acme/shop", 1).title).toBe("Propose again");
		expect(s.fake.pull("acme/shop", 1).user.login).toBe("alethia-fake[bot]");
	});

	it("refuses a commit whose precondition blob is not what the base holds", async () => {
		const s = setup();
		const host = githubProposeHost(s.app.apiBaseUrl, await token(s, "propose"), s.fake.fetch);
		const res = await host.openChangeRequest({
			repo: s.ref,
			baseBranch: "main",
			headBranch: "alethia/proposal-2",
			title: "t",
			body: "b",
			commitMessage: "m",
			files: [{ path: "alethia.yaml", content: "v2\n", expectedBlobSha: gitBlobSha("something else") }],
		});
		expect(res).toMatchObject({ ok: false, reason: "conflict" });
	});

	it("merges the head's changes over a base that moved, and moves a branch only by force", async () => {
		const s = setup();
		const pr = s.fake.openPullRequest("acme/shop", { head: "feature", user: ALICE, files: { "alethia.yaml": "v2\n" } });
		s.fake.commit("acme/shop", "main", { "README.md": "readme\n" });
		const merge = s.fake.merge("acme/shop", pr.number, ALICE);
		expect(s.fake.head("acme/shop", "main")).toBe(merge);
		expect(s.fake.fileAt("acme/shop", merge, "alethia.yaml")).toBe("v2\n");
		expect(s.fake.fileAt("acme/shop", merge, "README.md")).toBe("readme\n");
		expect(s.fake.pull("acme/shop", pr.number)).toMatchObject({ state: "closed", merged: true, mergeCommitSha: merge });

		s.fake.commit("acme/shop", "alethia/change-x", { "alethia.yaml": "stale\n" });
		const change = githubChangeHost(s.app.apiBaseUrl, await token(s, "propose"), s.fake.fetch);
		const reset = await change.resetBranch({ repo: s.ref, branch: "alethia/change-x", toBranch: "main" });
		expect(reset).toEqual({ ok: true, value: { sha: merge } });
	});
});

describe("checks, comments, Deployments and protection", () => {
	it("creates a check run on a head and moves the same one forward", async () => {
		const s = setup();
		const head = s.fake.head("acme/shop", "main");
		const host = githubLoopHost(s.app.apiBaseUrl, await token(s, "check"), s.fake.fetch);
		const created = await host.setCheck({ repo: s.ref, headSha: head, name: "Alethia plan", state: { status: "in_progress" }, title: "Planning", summary: "…", externalId: "x" });
		if (!created.ok) throw new Error(created.reason);
		await host.setCheck({ repo: s.ref, headSha: head, name: "Alethia plan", state: { status: "completed", conclusion: "success" }, title: "Planned", summary: "ok", checkId: created.value.checkId });
		const [run] = s.fake.checkRuns("acme/shop", head);
		expect(run).toMatchObject({ name: "Alethia plan", status: "completed", conclusion: "success", title: "Planned", externalId: "x" });
		expect(checkBodies(s.fake)).toHaveLength(2);
		expect(recordedCalls(s.fake).filter((c) => c.path.endsWith("/check-runs"))).toHaveLength(1);

		const sync = githubSyncHost(s.app.apiBaseUrl, await token(s, "check"), s.fake.fetch);
		expect(await sync.findCheck(s.ref, head, "Alethia plan")).toBe(String(run?.id));
		expect(await sync.findCheck(s.ref, head, "Alethia sync")).toBeNull();
	});

	it("keeps one sticky comment per pull request", async () => {
		const s = setup();
		const pr = s.fake.openPullRequest("acme/shop", { head: "feature", user: ALICE, files: { "alethia.yaml": "v2\n" } });
		const host = githubCommentHost(s.app.apiBaseUrl, await token(s, "comment"), s.app.slug, s.fake.fetch);
		const first = await host.upsertComment({ repo: s.ref, changeRequestNumber: pr.number, key: "plan-summary", body: "one" });
		const second = await host.upsertComment({ repo: s.ref, changeRequestNumber: pr.number, key: "plan-summary", body: "two" });
		expect(first).toMatchObject({ ok: true, value: { created: true } });
		expect(second).toMatchObject({ ok: true, value: { created: false } });
		const comments = s.fake.comments("acme/shop", pr.number);
		expect(comments).toHaveLength(1);
		expect(comments[0]?.body).toBe("<!-- alethia:plan-summary -->\ntwo");
	});

	it("records a Deployment, its statuses, and inactivates the environment's earlier one", async () => {
		const s = setup();
		const sha = s.fake.head("acme/shop", "main");
		const host = githubDeploymentHost(s.app.apiBaseUrl, await token(s, "deploy"), s.fake.fetch);
		for (const jobId of ["job-1", "job-2"]) {
			const made = await host.createDeployment({ repo: s.ref, sha, environment: "shop/production", jobId, production: true, description: "Apply by Alethia" });
			if (!made.ok) throw new Error(made.reason);
			expect(await host.findDeployment({ repo: s.ref, environment: "shop/production", jobId })).toEqual({ ok: true, value: made.value });
			await host.setDeploymentStatus({ repo: s.ref, deploymentId: made.value, state: "success", description: "done" });
		}
		const [first, second] = s.fake.deployments("acme/shop");
		expect(first?.statuses.map((x) => x.state)).toEqual(["success", "inactive"]);
		expect(second).toMatchObject({ sha, environment: "shop/production", payload: { alethia_job_id: "job-2" } });
	});

	it("answers branch protection as GitHub reports it", async () => {
		const s = setup();
		s.fake.commit("acme/shop", "dev", { "x.txt": "x" });
		const host = githubSyncHost(s.app.apiBaseUrl, await token(s, "check"), s.fake.fetch);
		expect(await host.getBranchProtection({ repo: s.ref, branch: "main" })).toEqual({ ok: true, value: { state: "protected" } });
		expect(await host.getBranchProtection({ repo: s.ref, branch: "dev" })).toEqual({ ok: true, value: { state: "unprotected" } });
		expect(await host.getBranchProtection({ repo: s.ref, branch: "nope" })).toEqual({ ok: true, value: { state: "unknown" } });
	});

	it("answers an arranged failure once", async () => {
		const s = setup();
		s.fake.failNext("GET", /\/contents\//, 502);
		const host = githubLoopHost(s.app.apiBaseUrl, await token(s, "check"), s.fake.fetch);
		expect(await host.readFile({ repo: s.ref, path: "alethia.yaml", ref: "main" })).toMatchObject({ ok: false, reason: "unavailable" });
		expect(await host.readFile({ repo: s.ref, path: "alethia.yaml", ref: "main" })).toMatchObject({ ok: true });
	});
});

describe("webhook deliveries", () => {
	/** The raw body and headers of a request, as the route reads them. */
	async function verify(req: Request, secret: string) {
		return verifyGitHubWebhook({ rawBody: new Uint8Array(await req.arrayBuffer()), headers: req.headers }, secret);
	}

	it("signs a pull_request delivery the console's verifier accepts, naming the installation", async () => {
		const s = setup();
		const pr = s.fake.openPullRequest("acme/shop", { head: "feature", user: ALICE, files: { "alethia.yaml": "v2\n" } });
		const verified = await verify(pullRequestDelivery(s.fake, "acme/shop", pr.number, "opened"), s.app.webhookSecret);
		if (!verified.ok) throw new Error(verified.reason);
		expect(verified.delivery).toMatchObject({ event: "pull_request", action: "opened", installationId: String(s.fake.installationId) });
		expect(verified.delivery.payload).toMatchObject({
			pull_request: { number: pr.number, head: { sha: pr.headSha, ref: "feature", repo: { id: 4242 } }, base: { ref: "main", repo: { id: 4242 } } },
			repository: { id: 4242 },
		});
	});

	it("produces a forged or unsigned delivery the verifier refuses", async () => {
		const s = setup();
		expect(await verify(webhookRequest(s.fake, "ping", { zen: "x" }, { secret: "wrong" }), s.app.webhookSecret)).toEqual({ ok: false, reason: "bad_signature" });
		expect(await verify(webhookRequest(s.fake, "ping", { zen: "x" }, { unsigned: true }), s.app.webhookSecret)).toEqual({ ok: false, reason: "missing_signature" });
	});

	it("names a fork's head repository, and the merger once merged", () => {
		const s = setup();
		const fork = s.fake.openPullRequest("acme/shop", { head: "evil", user: githubUser(666, "mallory"), files: { "alethia.yaml": "x\n" }, fork: { id: 9999, owner: "mallory" } });
		expect(s.fake.repository("acme/shop").branches.has("evil")).toBe(false);
		const pr = s.fake.openPullRequest("acme/shop", { head: "feature", user: ALICE, files: { "alethia.yaml": "v2\n" } });
		s.fake.merge("acme/shop", pr.number, githubUser(502, "bob"));
		const json = s.fake.pullJson(s.repo, s.fake.pull("acme/shop", fork.number));
		expect(json).toMatchObject({ head: { repo: { id: 9999 } }, base: { repo: { id: 4242 } } });
		expect(s.fake.pullJson(s.repo, s.fake.pull("acme/shop", pr.number))).toMatchObject({ merged: true, merged_by: { login: "bob" } });
	});
});
