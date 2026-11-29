// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The calls made as the App and as an installation (lib/git/github-app/app-client.ts), and the
// response mapping they share (lib/git/github-app/api.ts), against a fake GitHub.
//
// The load-bearing case is the token rule: a token is REQUESTED for one repository, and an answer
// wider than the request is REFUSED rather than handed to a job.

import { describe, expect, it } from "vitest";
import { failureForResponse, githubRequest } from "@/lib/git/github-app/api";
import {
	getInstallation,
	isGitHubId,
	LIST_PAGE_SIZE,
	listInstallationRepositories,
	mintRepositoryToken,
	tokenScopeProblem,
} from "@/lib/git/github-app/app-client";
import { z } from "zod";
import { fakeGitHub, testApp } from "./fake-github";

const TOKEN_PATH = "POST /app/installations/99/access_tokens";
const EXPIRES = "2026-11-29T13:00:00Z";

describe("isGitHubId", () => {
	it("accepts a positive decimal id and nothing that could change a path", () => {
		expect(isGitHubId("99")).toBe(true);
		for (const bad of ["", "0", "-1", "1/2", "../1", "1?x", "01", "1".repeat(20), " 1"]) {
			expect(isGitHubId(bad)).toBe(false);
		}
	});
});

describe("mintRepositoryToken", () => {
	it("asks for one repository, its contents at the level given, and metadata read — nothing else", async () => {
		const gh = fakeGitHub({
			[TOKEN_PATH]: {
				status: 201,
				body: {
					token: "ghs_x",
					expires_at: EXPIRES,
					permissions: { contents: "write", metadata: "read" },
					repository_selection: "selected",
					repositories: [{ id: 5 }],
				},
			},
		});
		const res = await mintRepositoryToken(testApp(), { installationId: "99", repositoryId: "5", contents: "write" }, gh.fetch);
		expect(res).toEqual({ ok: true, value: { token: "ghs_x", expiresAt: new Date(EXPIRES) } });
		expect(gh.requests).toHaveLength(1);
		const [req] = gh.requests;
		expect(req?.body).toEqual({ repository_ids: [5], permissions: { contents: "write", metadata: "read" } });
		expect(req?.authorization).toMatch(/^Bearer eyJ/);
	});

	it.each([
		["covers a second repository", { repositories: [{ id: 5 }, { id: 6 }], permissions: { contents: "read" } }],
		["covers a different repository", { repositories: [{ id: 6 }], permissions: { contents: "read" } }],
		["names no repository", { permissions: { contents: "read" } }],
		["carries a permission not asked for", { repositories: [{ id: 5 }], permissions: { contents: "read", pull_requests: "write" } }],
		["carries contents above the level asked", { repositories: [{ id: 5 }], permissions: { contents: "write" } }],
	])("refuses a token that %s", async (_label, extra) => {
		const gh = fakeGitHub({ [TOKEN_PATH]: { status: 201, body: { token: "ghs_wide", expires_at: EXPIRES, ...extra } } });
		const res = await mintRepositoryToken(testApp(), { installationId: "99", repositoryId: "5", contents: "read" }, gh.fetch);
		expect(res).toMatchObject({ ok: false, reason: "permission_denied" });
		expect(JSON.stringify(res)).not.toContain("ghs_wide");
	});

	it("sends nothing for an id that is not a GitHub id", async () => {
		const gh = fakeGitHub({});
		const res = await mintRepositoryToken(testApp(), { installationId: "99", repositoryId: "5/../6", contents: "read" }, gh.fetch);
		expect(res.ok).toBe(false);
		expect(gh.requests).toHaveLength(0);
		const res2 = await mintRepositoryToken(testApp(), { installationId: "x", repositoryId: "5", contents: "read" }, gh.fetch);
		expect(res2.ok).toBe(false);
		expect(gh.requests).toHaveLength(0);
	});

	it("passes GitHub's refusal through as a contract failure", async () => {
		const gh = fakeGitHub({ [TOKEN_PATH]: { status: 404, body: { message: "Not Found" } } });
		const res = await mintRepositoryToken(testApp(), { installationId: "99", repositoryId: "5", contents: "read" }, gh.fetch);
		expect(res).toMatchObject({ ok: false, reason: "not_found" });
	});

	it("refuses a token with no readable expiry", async () => {
		const gh = fakeGitHub({
			[TOKEN_PATH]: { status: 201, body: { token: "t", expires_at: "soon", repositories: [{ id: 5 }], permissions: {} } },
		});
		const res = await mintRepositoryToken(testApp(), { installationId: "99", repositoryId: "5", contents: "read" }, gh.fetch);
		expect(res).toMatchObject({ ok: false, reason: "unavailable" });
	});
});

describe("tokenScopeProblem", () => {
	it("allows a narrower grant than asked", () => {
		expect(
			tokenScopeProblem(
				{ installationId: "1", repositoryId: "5", permissions: { contents: "write", metadata: "read" } },
				{ token: "t", expires_at: EXPIRES, repositories: [{ id: 5 }], permissions: { contents: "read" } },
			),
		).toBeNull();
	});
});

describe("getInstallation", () => {
	it("reads the account, selection, permissions and suspension", async () => {
		const gh = fakeGitHub({
			"GET /app/installations/99": {
				body: {
					id: 99,
					account: { id: 7, login: "acme", type: "Organization" },
					repository_selection: "selected",
					permissions: { contents: "write", metadata: "read" },
					suspended_at: "2026-11-01T00:00:00Z",
				},
			},
		});
		const res = await getInstallation(testApp(), "99", gh.fetch);
		expect(res).toEqual({
			ok: true,
			value: {
				installationId: "99",
				account: { id: "7", login: "acme", type: "organization" },
				repositorySelection: "selected",
				permissions: { contents: "write", metadata: "read" },
				suspended: true,
			},
		});
	});

	it("maps a user account, and refuses an enterprise one", async () => {
		const base = { id: 99, repository_selection: "all", permissions: {} };
		const user = fakeGitHub({ "GET /app/installations/99": { body: { ...base, account: { id: 1, login: "me", type: "User" } } } });
		const u = await getInstallation(testApp(), "99", user.fetch);
		expect(u.ok && u.value.account.type).toBe("user");
		expect(u.ok && u.value.suspended).toBe(false);
		const ent = fakeGitHub({ "GET /app/installations/99": { body: { ...base, account: { id: 1, login: "e", type: "Enterprise" } } } });
		expect(await getInstallation(testApp(), "99", ent.fetch)).toMatchObject({ ok: false, reason: "unsupported" });
		const none = fakeGitHub({ "GET /app/installations/99": { body: { ...base, account: null } } });
		expect(await getInstallation(testApp(), "99", none.fetch)).toMatchObject({ ok: false, reason: "unsupported" });
	});

	it("refuses a non-id without a request", async () => {
		const gh = fakeGitHub({});
		expect(await getInstallation(testApp(), "1/../2", gh.fetch)).toMatchObject({ ok: false, reason: "not_found" });
		expect(gh.requests).toHaveLength(0);
	});
});

describe("listInstallationRepositories", () => {
	/** A page of `n` repositories starting at id `from`. */
	function page(from: number, n: number) {
		return {
			total_count: 0,
			repositories: Array.from({ length: n }, (_, i) => ({
				id: from + i,
				full_name: `acme/r${from + i}`,
				default_branch: "main",
				private: i % 2 === 0,
			})),
		};
	}

	it("lists with a metadata-only token and reads every page", async () => {
		const gh = fakeGitHub({
			[TOKEN_PATH]: { status: 201, body: { token: "ghs_meta", expires_at: EXPIRES, permissions: { metadata: "read" } } },
			"GET /installation/repositories": (req) =>
				req.url.searchParams.get("page") === "1" ? { body: page(1, LIST_PAGE_SIZE) } : { body: page(1000, 3) },
		});
		const res = await listInstallationRepositories(testApp(), "99", gh.fetch);
		expect(res.ok && res.value.length).toBe(LIST_PAGE_SIZE + 3);
		expect(res.ok && res.value[0]).toEqual({ repositoryId: "1", fullName: "acme/r1", defaultBranch: "main", private: true });
		expect(gh.requests[0]?.body).toEqual({ permissions: { metadata: "read" } });
		expect(gh.requests[1]?.authorization).toBe("Bearer ghs_meta");
	});

	it("refuses the listing when a page fails, rather than returning it short", async () => {
		const gh = fakeGitHub({
			[TOKEN_PATH]: { status: 201, body: { token: "t", expires_at: EXPIRES, permissions: { metadata: "read" } } },
			"GET /installation/repositories": (req) =>
				req.url.searchParams.get("page") === "1" ? { body: page(1, LIST_PAGE_SIZE) } : { status: 502 },
		});
		expect(await listInstallationRepositories(testApp(), "99", gh.fetch)).toMatchObject({ ok: false, reason: "unavailable" });
	});

	it("refuses when the listing token cannot be minted", async () => {
		const gh = fakeGitHub({ [TOKEN_PATH]: { status: 403, body: {} } });
		expect(await listInstallationRepositories(testApp(), "99", gh.fetch)).toMatchObject({ ok: false, reason: "permission_denied" });
	});
});

describe("failureForResponse and githubRequest", () => {
	it.each([
		[429, {}, "rate_limited"],
		[403, { "x-ratelimit-remaining": "0" }, "rate_limited"],
		[403, { "retry-after": "30" }, "rate_limited"],
		[403, {}, "permission_denied"],
		[401, {}, "permission_denied"],
		[404, {}, "not_found"],
		[409, {}, "conflict"],
		[422, {}, "conflict"],
		[500, {}, "unavailable"],
	])("maps %i %o to %s", (status, headers, reason) => {
		const res = failureForResponse(new Response(null, { status, headers }), "GET /x");
		expect(res).toMatchObject({ ok: false, reason });
	});

	it("carries a stated wait on a rate limit", () => {
		const res = failureForResponse(new Response(null, { status: 429, headers: { "retry-after": "12" } }), "GET /x");
		expect(res).toMatchObject({ ok: false, reason: "rate_limited", retryAfterSeconds: 12 });
		const reset = String(Math.floor(Date.now() / 1000) + 50);
		const viaReset = failureForResponse(
			new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset } }),
			"GET /x",
		);
		expect(viaReset.ok === false && viaReset.retryAfterSeconds).toBeGreaterThan(0);
	});

	it("reports a network error, a non-JSON body and an unexpected shape as unavailable, without the query", async () => {
		const schema = z.object({ a: z.number() });
		const thrown = await githubRequest({
			method: "GET",
			url: "https://api.github.com/x?secret=1",
			token: "t",
			schema,
			fetchImpl: async () => {
				throw new Error("boom");
			},
		});
		expect(thrown).toMatchObject({ ok: false, reason: "unavailable" });
		expect(thrown.ok === false && thrown.message).not.toContain("secret");
		const notJson = await githubRequest({
			method: "GET",
			url: "https://api.github.com/x",
			token: "t",
			schema,
			fetchImpl: async () => new Response("<html>", { status: 200 }),
		});
		expect(notJson).toMatchObject({ ok: false, reason: "unavailable" });
		const wrongShape = await githubRequest({
			method: "GET",
			url: "https://api.github.com/x",
			token: "t",
			schema,
			fetchImpl: async () => new Response(JSON.stringify({ a: "no" }), { status: 200 }),
		});
		expect(wrongShape).toMatchObject({ ok: false, reason: "unavailable" });
	});
});
