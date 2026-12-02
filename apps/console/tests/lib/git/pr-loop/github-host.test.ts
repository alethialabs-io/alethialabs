// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G5 (#6879): the loop's GitHub calls. A missing file is an answer (null), a path that could climb
// off the contents endpoint is refused before any request, and a check is created once and then
// updated by its id. Against the stateful fake GitHub (GIT-G13, tests/git/fake-github), with a real
// check-scoped loop token, so the calls are also proven to need no more than that token holds.

import { describe, expect, it } from "vitest";
import { mintPullRequestLoopToken } from "@/lib/git/github-app/app-client";
import { githubLoopHost } from "@/lib/git/pr-loop/github-host";
import { fakeAppCredentials, fakeGitHub, gitBlobSha, recordedCalls } from "../../../git/fake-github";

const DESIGN = "project: shop\n";

/** A fake holding `acme/shop` with `alethia.yaml`, and a loop host over a check token for it. */
async function setup() {
	const app = fakeAppCredentials();
	const gh = fakeGitHub(app);
	gh.addRepository({ id: 2, owner: "acme", name: "shop", files: { "alethia.yaml": DESIGN } });
	const repo = { installationId: String(gh.installationId), repositoryId: "2", owner: "acme", name: "shop" };
	const minted = await mintPullRequestLoopToken(app, { ...repo, access: "check" }, gh.fetch);
	if (!minted.ok) throw new Error(minted.reason);
	return { gh, repo, head: gh.head("acme/shop", "main"), host: githubLoopHost(app.apiBaseUrl, minted.value.token, gh.fetch) };
}

describe("githubLoopHost", () => {
	it("reads a file, answers null for a missing one, and refuses a climbing path unasked", async () => {
		const { gh, repo, head, host } = await setup();
		expect(await host.readFile({ repo, path: "alethia.yaml", ref: head })).toEqual({
			ok: true,
			value: { path: "alethia.yaml", ref: head, blobSha: gitBlobSha(DESIGN), content: DESIGN },
		});
		expect(await host.readFile({ repo, path: "missing.yaml", ref: head })).toEqual({ ok: true, value: null });
		const before = gh.requests.length;
		const climbed = await host.readFile({ repo, path: "../../../user", ref: head });
		expect(climbed.ok).toBe(false);
		expect(gh.requests.length).toBe(before);
	});

	it("creates a check, then updates it by id", async () => {
		const { gh, repo, head, host } = await setup();
		const created = await host.setCheck({
			repo,
			headSha: head,
			name: "Alethia plan",
			state: { status: "in_progress" },
			title: "Planning",
			summary: "…",
		});
		if (!created.ok) throw new Error(created.reason);
		await host.setCheck({
			repo,
			headSha: head,
			name: "Alethia plan",
			state: { status: "completed", conclusion: "success" },
			title: "Planned",
			summary: "…",
			checkId: created.value.checkId,
		});
		const calls = recordedCalls(gh).filter((c) => c.path.startsWith("/repos/"));
		expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			"POST /repos/acme/shop/check-runs",
			`PATCH /repos/acme/shop/check-runs/${created.value.checkId}`,
		]);
		expect(calls[1]?.body).toMatchObject({ status: "completed", conclusion: "success" });
		expect(gh.checkRuns("acme/shop", head)).toEqual([
			expect.objectContaining({ id: Number(created.value.checkId), status: "completed", conclusion: "success", title: "Planned" }),
		]);
	});
});
