// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Bitbucket repository listing behind the picker and the CLI (lib/git/bitbucket-repositories.ts).
// The bodies below are Bitbucket Cloud's published shapes: the `/2.0/user/workspaces` row is the
// example in its OpenAPI document (`swagger.v3.json`, `paginated_workspace_access`), the repository
// row carries the `repository` fields the picker reads, and the error body is its `error` schema
// (`{ type: "error", error: { message, detail? } }`). Only `fetch` is stubbed.

import { describe, expect, it, vi } from "vitest";
import {
	BITBUCKET_API,
	listBitbucketRepositories,
	toBitbucketRepository,
	type BitbucketFetch,
} from "@/lib/git/bitbucket-repositories";

/** A `/2.0/user/workspaces` row, as Bitbucket's OpenAPI example has it. */
function workspaceAccess(slug: string) {
	return {
		administrator: true,
		type: "workspace_access",
		workspace: {
			links: {
				avatar: { href: `https://api.bitbucket.org/workspaces/${slug}/avatar/` },
				self: { href: `https://api.bitbucket.org/2.0/workspaces/${slug}` },
			},
			slug,
			type: "workspace_base",
			uuid: "{470c176d-3574-44ea-bb41-89e8638bcca4}",
		},
	};
}

/** A `/2.0/repositories/{workspace}` row with the fields Bitbucket sends that the picker reads. */
function repository(workspace: string, slug: string, over: Record<string, unknown> = {}) {
	return {
		type: "repository",
		uuid: `{${workspace}-${slug}}`,
		name: slug,
		full_name: `${workspace}/${slug}`,
		slug,
		is_private: true,
		scm: "git",
		mainbranch: { type: "branch", name: "main" },
		workspace: { type: "workspace", slug },
		links: {
			html: { href: `https://bitbucket.org/${workspace}/${slug}` },
			self: { href: `https://api.bitbucket.org/2.0/repositories/${workspace}/${slug}` },
		},
		updated_on: "2026-12-20T10:00:00.000000+00:00",
		...over,
	};
}

/** A paginated Bitbucket body. */
function page(values: unknown[], next?: string) {
	return { pagelen: 100, page: 1, size: values.length, values, ...(next ? { next } : {}) };
}

/** A Response with `body` as JSON (or as text when a string). */
function answer(body: unknown, status = 200): Response {
	return new Response(typeof body === "string" ? body : JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

/** A fetch that answers each URL from `routes` (exact match), and 404 otherwise. */
function routed(routes: Record<string, () => Response>) {
	const calls: { url: string; init: RequestInit }[] = [];
	const impl: BitbucketFetch = async (url, init) => {
		calls.push({ url, init });
		const route = routes[url];
		return route ? route() : answer({ type: "error", error: { message: `no route ${url}` } }, 404);
	};
	return { impl: vi.fn(impl), calls };
}

const WORKSPACES = `${BITBUCKET_API}/user/workspaces?pagelen=100`;
const reposOf = (slug: string) => `${BITBUCKET_API}/repositories/${slug}?pagelen=100&sort=-updated_on`;

describe("listBitbucketRepositories", () => {
	it("lists a private repository in a workspace the account owns, per workspace and never cross-workspace", async () => {
		const { impl, calls } = routed({
			[WORKSPACES]: () => answer(page([workspaceAccess("alethia-e2e")])),
			[reposOf("alethia-e2e")]: () => answer(page([repository("alethia-e2e", "alethia-e2e-apps")])),
		});

		const r = await listBitbucketRepositories("tok", impl);

		expect(r).toEqual({
			ok: true,
			repositories: [
				{
					id: "{alethia-e2e-alethia-e2e-apps}",
					name: "alethia-e2e-apps",
					full_name: "alethia-e2e/alethia-e2e-apps",
					url: "https://bitbucket.org/alethia-e2e/alethia-e2e-apps",
					private: true,
					default_branch: "main",
					provider: "bitbucket",
				},
			],
		});
		// The removed cross-workspace listing (CHANGE-2770) is never asked, and no `role` filter hides
		// a workspace owner's implicitly-accessible repositories.
		expect(calls.map((c) => c.url)).toEqual([WORKSPACES, reposOf("alethia-e2e")]);
		expect(calls.some((c) => c.url.includes("role="))).toBe(false);
		expect(calls[0].init.headers).toEqual({ Authorization: "Bearer tok", Accept: "application/json" });
	});

	it("follows `next` across pages and across several workspaces", async () => {
		const page2 = `${BITBUCKET_API}/repositories/a?pagelen=100&sort=-updated_on&page=2`;
		const { impl } = routed({
			[WORKSPACES]: () => answer(page([workspaceAccess("a"), workspaceAccess("b")])),
			[reposOf("a")]: () => answer(page([repository("a", "one")], page2)),
			[page2]: () => answer(page([repository("a", "two")])),
			[reposOf("b")]: () => answer(page([repository("b", "three", { mainbranch: null, is_private: false })])),
		});

		const r = await listBitbucketRepositories("tok", impl);

		if (!r.ok) throw new Error(r.message);
		expect(r.repositories.map((x) => x.full_name)).toEqual(["a/one", "a/two", "b/three"]);
		// No main branch yet: the picker's default.
		expect(r.repositories[2]).toMatchObject({ default_branch: "main", private: false });
	});

	it("never sends the token to a `next` link off Bitbucket's API host", async () => {
		const { impl, calls } = routed({
			[WORKSPACES]: () => answer(page([workspaceAccess("a")])),
			[reposOf("a")]: () => answer(page([repository("a", "one")], "https://evil.example/2.0/steal")),
		});

		const r = await listBitbucketRepositories("tok", impl);

		expect(r.ok).toBe(true);
		expect(calls.map((c) => c.url)).not.toContain("https://evil.example/2.0/steal");
	});

	it("answers an empty list, not an error, for an account with no workspace", async () => {
		const { impl, calls } = routed({ [WORKSPACES]: () => answer(page([])) });
		expect(await listBitbucketRepositories("tok", impl)).toEqual({ ok: true, repositories: [] });
		expect(calls).toHaveLength(1);
	});

	it("skips a malformed row instead of dropping the whole list", async () => {
		const { impl } = routed({
			[WORKSPACES]: () => answer(page([workspaceAccess("a"), { workspace: {} }])),
			[reposOf("a")]: () => answer(page([{ uuid: "{x}" }, repository("a", "ok")])),
		});
		const r = await listBitbucketRepositories("tok", impl);
		if (!r.ok) throw new Error(r.message);
		expect(r.repositories.map((x) => x.full_name)).toEqual(["a/ok"]);
	});

	it("says why when Bitbucket refuses the workspace listing (403: a missing permission)", async () => {
		const { impl } = routed({
			[WORKSPACES]: () =>
				answer(
					{
						type: "error",
						error: {
							message: "Your credentials lack one or more required privilege scopes.",
							detail: { granted: ["repository"], required: ["account"] },
						},
					},
					403,
				),
		});

		const r = await listBitbucketRepositories("tok", impl);

		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect(r.status).toBe(403);
		expect(r.authErrorCode).toBeUndefined();
		expect(r.message).toContain("Your credentials lack one or more required privilege scopes.");
		expect(r.message).toContain("Account: Read and Repositories: Read");
	});

	it("marks an expired token as token_expired, so the picker offers to reconnect", async () => {
		const { impl } = routed({
			[WORKSPACES]: () => answer({ type: "error", error: { message: "Access token expired." } }, 401),
		});
		const r = await listBitbucketRepositories("tok", impl);
		expect(r).toMatchObject({ ok: false, status: 401, authErrorCode: "token_expired" });
	});

	it("marks any other 401 as unauthorized", async () => {
		const { impl } = routed({ [WORKSPACES]: () => answer("Unauthorized", 401) });
		const r = await listBitbucketRepositories("tok", impl);
		expect(r).toMatchObject({ ok: false, status: 401, authErrorCode: "unauthorized" });
		if (!r.ok) expect(r.message).toContain("Unauthorized");
	});

	it("keeps the workspaces that answered when another fails, and fails with the reason when all do", async () => {
		const partly = routed({
			[WORKSPACES]: () => answer(page([workspaceAccess("a"), workspaceAccess("b")])),
			[reposOf("a")]: () => answer(page([repository("a", "one")])),
			[reposOf("b")]: () => answer({ type: "error", error: { message: "boom" } }, 500),
		});
		const some = await listBitbucketRepositories("tok", partly.impl);
		if (!some.ok) throw new Error(some.message);
		expect(some.repositories.map((x) => x.full_name)).toEqual(["a/one"]);

		const none = routed({
			[WORKSPACES]: () => answer(page([workspaceAccess("b")])),
			[reposOf("b")]: () => answer({ type: "error", error: { message: "boom" } }, 500),
		});
		const r = await listBitbucketRepositories("tok", none.impl);
		expect(r).toMatchObject({ ok: false, status: 500 });
		if (!r.ok) expect(r.message).toBe('Bitbucket answered 500 while listing the repositories of workspace "b": boom');
	});

	it("says Bitbucket did not answer when the request throws", async () => {
		const impl: BitbucketFetch = async () => {
			throw new TypeError("fetch failed");
		};
		const r = await listBitbucketRepositories("tok", impl);
		expect(r).toMatchObject({ ok: false, status: null });
		if (!r.ok) expect(r.message).toContain("did not answer");
	});

	it("encodes the workspace slug into the path", async () => {
		const { impl, calls } = routed({
			[WORKSPACES]: () => answer(page([workspaceAccess("../admin")])),
		});
		await listBitbucketRepositories("tok", impl);
		expect(calls[1].url).toBe(`${BITBUCKET_API}/repositories/..%2Fadmin?pagelen=100&sort=-updated_on`);
	});
});

describe("toBitbucketRepository", () => {
	it("refuses a row without the fields the picker needs", () => {
		expect(toBitbucketRepository({ uuid: "{x}", name: "x" })).toBeNull();
		expect(toBitbucketRepository(null)).toBeNull();
	});
});
