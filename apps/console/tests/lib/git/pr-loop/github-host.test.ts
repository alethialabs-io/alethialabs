// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G5 (#6879): the loop's GitHub calls. A missing file is an answer (null), a path that could climb
// off the contents endpoint is refused before any request, and a check is created once and then
// updated by its id.

import { describe, expect, it } from "vitest";
import { githubLoopHost } from "@/lib/git/pr-loop/github-host";
import { fakeGitHub } from "./fake-github";

const REPO = { installationId: "1", repositoryId: "2", owner: "acme", name: "shop" };
const HEAD = "a".repeat(40);

describe("githubLoopHost", () => {
	it("reads a file, answers null for a missing one, and refuses a climbing path unasked", async () => {
		const gh = fakeGitHub({ [HEAD]: { "alethia.yaml": { sha: "b".repeat(40), content: "project: shop\n" } } });
		const host = githubLoopHost("https://api.github.test", "tok", gh.fetch);
		expect(await host.readFile({ repo: REPO, path: "alethia.yaml", ref: HEAD })).toEqual({
			ok: true,
			value: { path: "alethia.yaml", ref: HEAD, blobSha: "b".repeat(40), content: "project: shop\n" },
		});
		expect(await host.readFile({ repo: REPO, path: "missing.yaml", ref: HEAD })).toEqual({ ok: true, value: null });
		const before = gh.calls.length;
		const climbed = await host.readFile({ repo: REPO, path: "../../../user", ref: HEAD });
		expect(climbed.ok).toBe(false);
		expect(gh.calls.length).toBe(before);
	});

	it("creates a check, then updates it by id", async () => {
		const gh = fakeGitHub();
		const host = githubLoopHost("https://api.github.test", "tok", gh.fetch);
		const created = await host.setCheck({
			repo: REPO,
			headSha: HEAD,
			name: "Alethia plan",
			state: { status: "in_progress" },
			title: "Planning",
			summary: "…",
		});
		expect(created).toEqual({ ok: true, value: { checkId: "9001" } });
		await host.setCheck({
			repo: REPO,
			headSha: HEAD,
			name: "Alethia plan",
			state: { status: "completed", conclusion: "success" },
			title: "Planned",
			summary: "…",
			checkId: "9001",
		});
		expect(gh.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			"POST /repos/acme/shop/check-runs",
			"PATCH /repos/acme/shop/check-runs/9001",
		]);
		expect(gh.calls[1]?.body).toMatchObject({ status: "completed", conclusion: "success" });
	});
});
