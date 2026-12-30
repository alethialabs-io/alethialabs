// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The GitLab picker listing (create-project audit CP-26): every page, not just the first 100; most
// recently active first; the token sent to the configured host only; a failed page said, not hidden.

import { describe, expect, it, vi } from "vitest";
import {
	GITLAB_MAX_PAGES,
	gitlabProjectsUrl,
	listGitLabRepositories,
	nextLink,
} from "@/lib/git/gitlab-repositories";

const BASE = "https://gitlab.example.com";

/** A GitLab project row. */
function project(id: number, lastActivity: string | null) {
	return {
		id,
		name: `p${id}`,
		path_with_namespace: `acme/p${id}`,
		web_url: `${BASE}/acme/p${id}`,
		visibility: id % 2 === 0 ? "public" : "private",
		default_branch: id === 3 ? null : "main",
		last_activity_at: lastActivity,
	};
}

/** A page answer, with a `Link` to `next` when given. */
function page(rows: unknown[], next?: string): Response {
	const headers = new Headers({ "content-type": "application/json" });
	if (next) headers.set("link", `<${next}>; rel="next"`);
	return new Response(JSON.stringify(rows), { status: 200, headers });
}

describe("nextLink", () => {
	it("reads the next URL out of a Link header with several relations", () => {
		expect(nextLink(`<${BASE}/a>; rel="first", <${BASE}/b>; rel="next"`)).toBe(`${BASE}/b`);
		expect(nextLink(`<${BASE}/a>; rel="first"`)).toBeNull();
		expect(nextLink(null)).toBeNull();
	});
});

describe("listGitLabRepositories", () => {
	it("follows every page and lists the most recently active first", async () => {
		const second = `${BASE}/api/v4/projects?cursor=2`;
		const fetchImpl = vi.fn(async (url: string) =>
			url === gitlabProjectsUrl(BASE)
				? page([project(4, "2026-12-01T00:00:00Z"), project(3, "2026-12-20T00:00:00Z")], second)
				: page([project(2, null), project(1, "2026-12-10T00:00:00Z")]),
		);
		const listed = await listGitLabRepositories(BASE, "tok", fetchImpl);
		if (!listed.ok) throw new Error(listed.message);
		expect(listed.repositories.map((r) => r.full_name)).toEqual(["acme/p3", "acme/p1", "acme/p4", "acme/p2"]);
		expect(listed.repositories[0]).toEqual({
			id: "3",
			name: "p3",
			full_name: "acme/p3",
			url: `${BASE}/acme/p3`,
			private: true,
			default_branch: "main",
			provider: "gitlab",
		});
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		expect(fetchImpl.mock.calls[1]?.[0]).toBe(second);
	});

	it("never follows a next link off the configured host", async () => {
		const fetchImpl = vi.fn(async () => page([project(1, null)], "https://elsewhere.example/api/v4/projects?cursor=2"));
		const listed = await listGitLabRepositories(BASE, "tok", fetchImpl);
		expect(listed.ok && listed.repositories).toHaveLength(1);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});

	it("stops at the page bound", async () => {
		let n = 0;
		const fetchImpl = vi.fn(async () => {
			n += 1;
			return page([project(n, null)], `${BASE}/api/v4/projects?cursor=${n + 1}`);
		});
		const listed = await listGitLabRepositories(BASE, "tok", fetchImpl);
		expect(fetchImpl).toHaveBeenCalledTimes(GITLAB_MAX_PAGES);
		expect(listed.ok && listed.repositories).toHaveLength(GITLAB_MAX_PAGES);
	});

	it("answers a refused page with GitLab's text, and a 401 as a link to reconnect", async () => {
		const fetchImpl = vi.fn(async () => new Response("401 Unauthorized", { status: 401 }));
		expect(await listGitLabRepositories(BASE, "tok", fetchImpl)).toEqual({
			ok: false,
			status: 401,
			message: "Failed to fetch GitLab repos: 401 Unauthorized",
			authErrorCode: "unauthorized",
		});
	});
});
