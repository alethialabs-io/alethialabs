// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Pins the GitLab and Bitbucket bot-credential clients (#9434): the exact requests they make, how each
// provider answer maps to a reason the mint acts on, that the scope checks accept exactly the read-only
// set and nothing wider, and which repositories a credential's namespace covers.

import { describe, expect, it, vi } from "vitest";
import {
	BITBUCKET_TOKEN_USERNAME,
	bitbucketScopeProblem,
	checkBitbucketWorkspace,
	mintBitbucketToken,
} from "@/lib/git/bot-token/bitbucket";
import {
	GITLAB_TOKEN_USERNAME,
	type GitlabTokenOwner,
	gitlabExpiryDate,
	gitlabKindFor,
	gitlabOwnerFor,
	gitlabRotateUrl,
	gitlabScopeProblem,
	inspectGitlabTokenSelf,
	rotateGitlabToken,
} from "@/lib/git/bot-token/gitlab";
import { namespaceCovers, normalizeNamespace, repoPathSegments } from "@/lib/git/bot-token/repo-path";

/** A fetch answering `status` with `body` as JSON, recording each call. */
function fakeFetch(status: number, body: unknown = {}) {
	return vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body), { status }));
}

describe("a dedicated bot user's personal access token", () => {
	it("rotates through the personal self-rotate endpoint, whatever the path", () => {
		expect(gitlabRotateUrl("https://gitlab.com/", "user", "acme/platform")).toBe(
			"https://gitlab.com/api/v4/personal_access_tokens/self/rotate",
		);
	});

	it("says a token that is not a personal access token should be saved as a group or project one", async () => {
		const res = await rotateGitlabToken(
			{ gitlabBaseUrl: "https://gitlab.com", owner: "user", path: "acme", token: "t", expiresOn: "2026-12-31" },
			fakeFetch(405),
		);
		expect(res).toMatchObject({ ok: false, reason: "not_found" });
		expect(JSON.stringify(res)).toContain("not a personal access token");
	});

	it("maps each owner to its stored kind and back", () => {
		const owners: GitlabTokenOwner[] = ["group", "project", "user"];
		for (const owner of owners) expect(gitlabOwnerFor(gitlabKindFor(owner))).toBe(owner);
		expect(gitlabKindFor("user")).toBe("gitlab_personal_token");
	});

	it("reads the token's id, user and scopes without changing it", async () => {
		const fetchImpl = fakeFetch(200, { id: 5, user_id: 77, scopes: ["read_repository", "self_rotate"], active: true });
		const res = await inspectGitlabTokenSelf({ gitlabBaseUrl: "https://gitlab.com", token: "CANARY-pasted" }, fetchImpl);
		expect(res).toEqual({ ok: true, value: { tokenId: "5", userId: "77", scopes: ["read_repository", "self_rotate"] } });
		const [url, init] = fetchImpl.mock.calls[0];
		expect(url).toBe("https://gitlab.com/api/v4/personal_access_tokens/self");
		expect(init.method).toBe("GET");
		expect(init.headers).toMatchObject({ "PRIVATE-TOKEN": "CANARY-pasted" });
	});

	it.each([
		[401, "revoked"],
		[403, "forbidden"],
		[503, "unavailable"],
	])("maps HTTP %i on inspection to %s, never echoing a token", async (status, reason) => {
		const res = await inspectGitlabTokenSelf({ gitlabBaseUrl: "https://gitlab.com", token: "t" }, fakeFetch(status, { message: "CANARY-body" }));
		expect(res).toMatchObject({ ok: false, reason });
		expect(JSON.stringify(res)).not.toContain("CANARY");
	});

	it("treats an inactive token as revoked", async () => {
		const res = await inspectGitlabTokenSelf(
			{ gitlabBaseUrl: "https://gitlab.com", token: "t" },
			fakeFetch(200, { id: 5, user_id: 77, scopes: [], active: false }),
		);
		expect(res).toMatchObject({ ok: false, reason: "revoked" });
	});
});

describe("rotateGitlabToken", () => {
	const input: Parameters<typeof rotateGitlabToken>[0] = {
		gitlabBaseUrl: "https://code.acme.example/",
		owner: "group",
		path: "acme/platform",
		token: "CANARY-old",
		expiresOn: "2026-12-31",
	};

	it("POSTs the group's self-rotate endpoint with the token it rotates and the new expiry", async () => {
		const fetchImpl = fakeFetch(200, {
			id: 42,
			token: "CANARY-new",
			expires_at: "2026-12-31",
			scopes: ["read_repository", "self_rotate"],
		});
		const res = await rotateGitlabToken(input, fetchImpl);
		expect(res).toEqual({
			ok: true,
			value: {
				token: "CANARY-new",
				tokenId: "42",
				expiresAt: new Date("2026-12-31T00:00:00Z"),
				scopes: ["read_repository", "self_rotate"],
			},
		});
		const [url, init] = fetchImpl.mock.calls[0];
		expect(url).toBe("https://code.acme.example/api/v4/groups/acme%2Fplatform/access_tokens/self/rotate");
		expect(init.method).toBe("POST");
		expect(init.headers).toMatchObject({ "PRIVATE-TOKEN": "CANARY-old" });
		expect(JSON.parse(String(init.body))).toEqual({ expires_at: "2026-12-31" });
	});

	it("uses the projects endpoint for a project token", async () => {
		const fetchImpl = fakeFetch(200, { id: 1, token: "t", expires_at: "2026-12-31", scopes: [] });
		await rotateGitlabToken({ ...input, owner: "project" }, fetchImpl);
		expect(fetchImpl.mock.calls[0][0]).toContain("/api/v4/projects/acme%2Fplatform/access_tokens/self/rotate");
	});

	it.each([
		[401, "revoked"],
		[403, "forbidden"],
		[404, "not_found"],
		[405, "not_found"],
		[429, "unavailable"],
		[503, "unavailable"],
		[400, "failed"],
	])("maps HTTP %i to %s, and never echoes a token", async (status, reason) => {
		const res = await rotateGitlabToken(input, fakeFetch(status, { message: "CANARY-body" }));
		expect(res).toMatchObject({ ok: false, reason });
		expect(JSON.stringify(res)).not.toContain("CANARY");
	});

	it("treats no answer as unavailable", async () => {
		const res = await rotateGitlabToken(input, async () => {
			throw new Error("ECONNRESET");
		});
		expect(res).toMatchObject({ ok: false, reason: "unavailable" });
	});

	it("refuses an answer that is not a rotated token", async () => {
		expect(await rotateGitlabToken(input, fakeFetch(200, { id: 1, expires_at: "2026-12-31" }))).toMatchObject({
			ok: false,
			reason: "failed",
		});
		expect(await rotateGitlabToken(input, fakeFetch(200, { id: 1, token: "t", expires_at: "never" }))).toMatchObject({
			ok: false,
			reason: "failed",
		});
	});

	it("asks for a 7-day expiry by default, as a UTC date", () => {
		expect(gitlabExpiryDate(new Date("2026-12-24T23:30:00Z"))).toBe("2026-12-31");
		expect(GITLAB_TOKEN_USERNAME).toBe("oauth2");
	});
});

describe("gitlabScopeProblem", () => {
	it("accepts exactly read_repository and self_rotate", () => {
		expect(gitlabScopeProblem(["self_rotate", "read_repository"])).toBeNull();
	});

	it.each([
		[["read_repository"], "self_rotate"],
		[["self_rotate"], "read_repository"],
		[["read_repository", "self_rotate", "api"], "api"],
		[["read_repository", "self_rotate", "write_repository"], "write_repository"],
	])("refuses %j, naming %s", (scopes, named) => {
		expect(gitlabScopeProblem(scopes)).toContain(named);
	});
});

describe("mintBitbucketToken", () => {
	it("uses the client credentials grant with the consumer as Basic auth", async () => {
		const fetchImpl = fakeFetch(200, { access_token: "CANARY-bb", expires_in: 7200, scopes: "repository" });
		const now = new Date("2026-12-24T10:00:00Z");
		const res = await mintBitbucketToken({ clientId: "key", clientSecret: "secret", now }, fetchImpl);
		expect(res).toEqual({
			ok: true,
			value: { token: "CANARY-bb", expiresAt: new Date("2026-12-24T12:00:00Z"), scopes: ["repository"] },
		});
		const [url, init] = fetchImpl.mock.calls[0];
		expect(url).toBe("https://bitbucket.org/site/oauth2/access_token");
		expect(init.body).toBe("grant_type=client_credentials");
		expect(init.headers).toMatchObject({ authorization: `Basic ${Buffer.from("key:secret").toString("base64")}` });
		expect(BITBUCKET_TOKEN_USERNAME).toBe("x-token-auth");
	});

	it("reads the newer `scope` field too", async () => {
		const res = await mintBitbucketToken(
			{ clientId: "k", clientSecret: "s" },
			fakeFetch(200, { access_token: "t", expires_in: 7200, scope: "repository pullrequest" }),
		);
		expect(res).toMatchObject({ ok: true, value: { scopes: ["repository", "pullrequest"] } });
	});

	it.each([
		[400, "revoked"],
		[401, "revoked"],
		[500, "unavailable"],
		[429, "unavailable"],
	])("maps HTTP %i to %s", async (status, reason) => {
		expect(await mintBitbucketToken({ clientId: "k", clientSecret: "s" }, fakeFetch(status))).toMatchObject({
			ok: false,
			reason,
		});
	});
});

describe("bitbucketScopeProblem", () => {
	it("accepts Repositories: Read alone", () => {
		expect(bitbucketScopeProblem(["repository"])).toBeNull();
	});

	it.each([[["repository", "repository:write"]], [["repository", "pullrequest"]], [["account"]], [[]]])(
		"refuses %j",
		(scopes) => {
			expect(bitbucketScopeProblem(scopes)).not.toBeNull();
		},
	);
});

describe("checkBitbucketWorkspace", () => {
	const URL_PRIVATE = "https://api.bitbucket.org/2.0/repositories/acme?q=is_private%3Dtrue&pagelen=1";

	it("asks for a private repository of the workspace with the minted token, and accepts one", async () => {
		const fetchImpl = fakeFetch(200, { values: [{ full_name: "acme/apps", is_private: true }] });
		expect(await checkBitbucketWorkspace({ token: "t", workspace: "acme" }, fetchImpl)).toEqual({ ok: true, value: true });
		expect(fetchImpl.mock.calls[0][0]).toBe(URL_PRIVATE);
		expect(fetchImpl.mock.calls[0][1].headers).toMatchObject({ authorization: "Bearer t" });
	});

	it("does not take a 200 alone as membership: another workspace's consumer sees an empty page", async () => {
		expect(await checkBitbucketWorkspace({ token: "t", workspace: "acme" }, fakeFetch(200, { values: [] }))).toMatchObject({
			ok: false,
			reason: "not_found",
		});
	});

	it("does not count a public repository, or one of another workspace", async () => {
		const publicOnly = fakeFetch(200, { values: [{ full_name: "acme/site", is_private: false }] });
		expect(await checkBitbucketWorkspace({ token: "t", workspace: "acme" }, publicOnly)).toMatchObject({ ok: false });
		const otherWorkspace = fakeFetch(200, { values: [{ full_name: "acme-other/apps", is_private: true }] });
		expect(await checkBitbucketWorkspace({ token: "t", workspace: "acme" }, otherWorkspace)).toMatchObject({ ok: false });
	});

	it("says a workspace the consumer cannot read is not found", async () => {
		expect(await checkBitbucketWorkspace({ token: "t", workspace: "other" }, fakeFetch(403))).toMatchObject({
			ok: false,
			reason: "not_found",
		});
	});

	it("answers unavailable when Bitbucket does not answer", async () => {
		expect(await checkBitbucketWorkspace({ token: "t", workspace: "acme" }, fakeFetch(503))).toMatchObject({
			ok: false,
			reason: "unavailable",
		});
	});
});

describe("repo paths and namespaces", () => {
	it("reads the path of every remote form, lowercased, .git dropped", () => {
		expect(repoPathSegments("https://gitlab.com/Acme/Platform/apps.git")).toEqual(["acme", "platform", "apps"]);
		expect(repoPathSegments("git@bitbucket.org:acme/apps.git")).toEqual(["acme", "apps"]);
		expect(repoPathSegments("ssh://git@gitlab.com/acme/apps")).toEqual(["acme", "apps"]);
		expect(repoPathSegments("https://gitlab.com/apps")).toBeNull();
		expect(repoPathSegments("https://gitlab.com/acme/../apps")).toBeNull();
	});

	it("normalizes a namespace and refuses a malformed one", () => {
		expect(normalizeNamespace("gitlab", " /Acme/Platform/ ")).toBe("acme/platform");
		expect(normalizeNamespace("bitbucket", "acme")).toBe("acme");
		expect(normalizeNamespace("bitbucket", "acme/apps")).toBeNull();
		expect(normalizeNamespace("gitlab", "acme//x")).toBeNull();
		expect(normalizeNamespace("gitlab", "acme/..")).toBeNull();
		expect(normalizeNamespace("gitlab", "")).toBeNull();
	});

	it("a GitLab namespace covers itself and everything below it, and no sibling with the same prefix", () => {
		expect(namespaceCovers("gitlab", "acme/platform", ["acme", "platform"])).toBe(true);
		expect(namespaceCovers("gitlab", "acme/platform", ["acme", "platform", "apps"])).toBe(true);
		expect(namespaceCovers("gitlab", "acme/platform", ["acme", "platform", "sub", "apps"])).toBe(true);
		expect(namespaceCovers("gitlab", "acme/platform", ["acme", "platform-ops", "apps"])).toBe(false);
		expect(namespaceCovers("gitlab", "acme/platform", ["acme", "apps"])).toBe(false);
	});

	it("a Bitbucket workspace covers exactly its own repositories", () => {
		expect(namespaceCovers("bitbucket", "acme", ["acme", "apps"])).toBe(true);
		expect(namespaceCovers("bitbucket", "acme", ["acme-ops", "apps"])).toBe(false);
		expect(namespaceCovers("bitbucket", "acme", ["acme", "x", "apps"])).toBe(false);
		expect(namespaceCovers("github", "acme", ["acme", "apps"])).toBe(false);
	});
});
