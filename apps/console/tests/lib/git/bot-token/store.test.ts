// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Pins saving a bot credential (#9434): a GitLab token is rotated before it is stored, so the copy the
// person pasted is never the one kept; a token whose scopes are wider than read is refused and its
// rotated replacement revoked; a Bitbucket consumer is stored only when it mints a Repositories: Read
// token that can see a private repository of the named workspace. Every refusal names the form field
// it is about. Removing or replacing a GitLab credential revokes its token, best effort, and only at
// the configured GitLab host. A dedicated bot user's personal access token is read and its account
// checked (through the saving person's own GitLab link) BEFORE it is rotated, so every refusal leaves
// the pasted token untouched: not the person's own account, not an administrator, Reporter or
// Developer in the namespace.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GitlabTokenOwner } from "@/lib/git/bot-token/gitlab";

vi.mock("@/lib/config/auth", () => ({ getGitlabBaseUrl: () => "https://code.acme.example" }));

vi.mock("@/lib/crypto/secrets", () => ({
	encryptSecret: (fields: Record<string, string>) => ({ v: 1, iv: "", tag: "", data: JSON.stringify(fields) }),
	decryptSecret: (envelope: { data: string }) => JSON.parse(envelope.data),
}));

vi.mock("@/lib/observability/log", () => {
	const l = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => l };
	return { log: l };
});

/** What the upsert was given. */
let inserted: Record<string, unknown> | null = null;
/** The credential already stored at the save's key (its sealed secret), or null. */
let existing: { secret: unknown } | null = null;
/** The row a delete removes, or null when none matches. */
let deletable: Record<string, unknown> | null = null;

/** An identity-sealed envelope holding `fields`. */
function sealed(fields: Record<string, string>) {
	return { v: 1, iv: "", tag: "", data: JSON.stringify(fields) };
}

const fakeDb = {
	select: () => ({
		from: () => ({
			where: () => ({ limit: () => Promise.resolve(existing ? [existing] : []) }),
		}),
	}),
	delete: () => ({
		where: () => ({ returning: () => Promise.resolve(deletable ? [deletable] : []) }),
	}),
	insert: () => ({
		values: (values: Record<string, unknown>) => ({
			onConflictDoUpdate: () => {
				inserted = values;
				return {
					returning: () =>
						Promise.resolve([
							{
								...values,
								id: "cred-1",
								last_used_at: null,
								created_at: new Date("2026-12-24T10:00:00Z"),
							},
						]),
				};
			},
		}),
	}),
};
vi.mock("@/lib/db", () => ({ getServiceDb: () => fakeDb }));

/** A fetch that answers each call with the next of `answers`, recording calls. */
function scriptedFetch(...answers: { status: number; body?: unknown }[]) {
	let i = 0;
	return vi.fn(async (_url: string, _init: RequestInit) => {
		const a = answers[Math.min(i, answers.length - 1)];
		i += 1;
		return new Response(a.body === undefined ? null : JSON.stringify(a.body), { status: a.status });
	});
}

/** The fields an identity-sealed envelope holds, or null. */
function sealedFields(value: unknown): unknown {
	return typeof value === "object" && value !== null && "data" in value && typeof value.data === "string"
		? JSON.parse(value.data)
		: null;
}

const NOW = new Date("2026-12-24T10:00:00Z");

beforeEach(() => {
	inserted = null;
	existing = null;
	deletable = null;
});

describe("saveGitlabBotCredential", () => {
	it("rotates the pasted token and stores only its replacement, under the normalized path", async () => {
		const { saveGitlabBotCredential } = await import("@/lib/git/bot-token/store");
		const fetchImpl = scriptedFetch({
			status: 200,
			body: { id: 9, token: "CANARY-rotated", expires_at: "2026-12-31", scopes: ["read_repository", "self_rotate"] },
		});
		const res = await saveGitlabBotCredential(
			{ orgId: "org-1", userId: "u-1", owner: "project", path: "/Acme/Platform/Apps/", token: "CANARY-pasted", now: NOW },
			fetchImpl,
		);
		expect(res).toMatchObject({
			ok: true,
			credential: { namespace: "acme/platform/apps", kind: "gitlab_project_token", host: "code.acme.example" },
		});
		expect(fetchImpl.mock.calls[0][0]).toBe(
			"https://code.acme.example/api/v4/projects/acme%2Fplatform%2Fapps/access_tokens/self/rotate",
		);
		expect(sealedFields(inserted?.secret)).toEqual({ token: "CANARY-rotated" });
		expect(JSON.stringify(inserted)).not.toContain("CANARY-pasted");
		expect(inserted).toMatchObject({ org_id: "org-1", provider: "gitlab", token_id: "9", rotated_at: NOW, status: "active" });
		expect(JSON.stringify(res)).not.toContain("CANARY");
	});

	it("refuses a token with more than read access, revokes the rotated one, and stores nothing", async () => {
		const { saveGitlabBotCredential } = await import("@/lib/git/bot-token/store");
		const fetchImpl = scriptedFetch(
			{ status: 200, body: { id: 9, token: "CANARY-rotated", expires_at: "2026-12-31", scopes: ["api", "self_rotate", "read_repository"] } },
			{ status: 204 },
		);
		const res = await saveGitlabBotCredential(
			{ orgId: "org-1", userId: "u-1", owner: "group", path: "acme", token: "CANARY-pasted", now: NOW },
			fetchImpl,
		);
		expect(res).toMatchObject({ ok: false, field: "token" });
		expect(fetchImpl.mock.calls[1][0]).toBe("https://code.acme.example/api/v4/personal_access_tokens/self");
		expect(fetchImpl.mock.calls[1][1].headers).toMatchObject({ "PRIVATE-TOKEN": "CANARY-rotated" });
		expect(inserted).toBeNull();
	});

	it.each([
		[404, "namespace"],
		[401, "token"],
		[403, "token"],
	])("puts a GitLab %i under the %s field", async (status, field) => {
		const { saveGitlabBotCredential } = await import("@/lib/git/bot-token/store");
		const res = await saveGitlabBotCredential(
			{ orgId: "org-1", userId: "u-1", owner: "group", path: "acme", token: "t", now: NOW },
			scriptedFetch({ status }),
		);
		expect(res).toMatchObject({ ok: false, field });
		expect(inserted).toBeNull();
	});

	it("revokes the token of the credential it replaces, after storing the new one", async () => {
		const { saveGitlabBotCredential } = await import("@/lib/git/bot-token/store");
		existing = { secret: sealed({ token: "CANARY-previous" }) };
		const fetchImpl = scriptedFetch(
			{ status: 200, body: { id: 9, token: "CANARY-rotated", expires_at: "2026-12-31", scopes: ["read_repository", "self_rotate"] } },
			{ status: 204 },
		);
		const res = await saveGitlabBotCredential(
			{ orgId: "org-1", userId: "u-1", owner: "group", path: "acme", token: "CANARY-pasted", now: NOW },
			fetchImpl,
		);
		expect(res).toMatchObject({ ok: true, replaced: true });
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		expect(fetchImpl.mock.calls[1][0]).toBe("https://code.acme.example/api/v4/personal_access_tokens/self");
		expect(fetchImpl.mock.calls[1][1]).toMatchObject({ method: "DELETE", headers: { "PRIVATE-TOKEN": "CANARY-previous" } });
	});

	it("still saves when GitLab does not confirm revoking the replaced token", async () => {
		const { saveGitlabBotCredential } = await import("@/lib/git/bot-token/store");
		existing = { secret: sealed({ token: "CANARY-previous" }) };
		const fetchImpl = scriptedFetch(
			{ status: 200, body: { id: 9, token: "CANARY-rotated", expires_at: "2026-12-31", scopes: ["read_repository", "self_rotate"] } },
			{ status: 500 },
		);
		const res = await saveGitlabBotCredential(
			{ orgId: "org-1", userId: "u-1", owner: "group", path: "acme", token: "CANARY-pasted", now: NOW },
			fetchImpl,
		);
		expect(res).toMatchObject({ ok: true, replaced: true });
	});

	it("revokes nothing on a first save", async () => {
		const { saveGitlabBotCredential } = await import("@/lib/git/bot-token/store");
		const fetchImpl = scriptedFetch({
			status: 200,
			body: { id: 9, token: "CANARY-rotated", expires_at: "2026-12-31", scopes: ["read_repository", "self_rotate"] },
		});
		const res = await saveGitlabBotCredential(
			{ orgId: "org-1", userId: "u-1", owner: "group", path: "acme", token: "CANARY-pasted", now: NOW },
			fetchImpl,
		);
		expect(res).toMatchObject({ ok: true, replaced: false });
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});

	it("refuses a malformed path without calling GitLab", async () => {
		const { saveGitlabBotCredential } = await import("@/lib/git/bot-token/store");
		const fetchImpl = scriptedFetch({ status: 200 });
		const res = await saveGitlabBotCredential(
			{ orgId: "org-1", userId: "u-1", owner: "group", path: "acme/../x", token: "t" },
			fetchImpl,
		);
		expect(res).toMatchObject({ ok: false, field: "namespace" });
		expect(fetchImpl).not.toHaveBeenCalled();
	});
});

describe("saveGitlabBotCredential for a dedicated bot user's personal access token", () => {
	const API = "https://code.acme.example/api/v4";
	const BOT_USER: GitlabTokenOwner = "user";
	const SCOPES = ["read_repository", "self_rotate"];

	/** A GitLab answering by `METHOD url`; an unlisted request is a 404. Records each call. */
	function routedFetch(routes: Record<string, { status: number; body?: unknown }>) {
		return vi.fn(async (url: string, init: RequestInit) => {
			const a = routes[`${init.method ?? "GET"} ${url}`] ?? { status: 404, body: { message: "404 Not Found" } };
			return new Response(a.body === undefined ? null : JSON.stringify(a.body), { status: a.status });
		});
	}

	/** The routes of a bot account that passes every check, with `over` replacing any of them. */
	function botRoutes(over: Record<string, { status: number; body?: unknown }> = {}) {
		return {
			[`GET ${API}/personal_access_tokens/self`]: { status: 200, body: { id: 5, user_id: 77, scopes: SCOPES, active: true } },
			[`GET ${API}/user`]: { status: 200, body: { id: 1, username: "maria" } },
			[`GET ${API}/users/77`]: { status: 200, body: { id: 77, username: "acme-alethia-bot", state: "active", bot: false } },
			[`GET ${API}/groups/acme%2Fplatform/members/all/77`]: { status: 200, body: { id: 77, access_level: 20 } },
			[`POST ${API}/personal_access_tokens/self/rotate`]: {
				status: 200,
				body: { id: 6, token: "CANARY-rotated", expires_at: "2026-12-31", scopes: SCOPES, user_id: 77 },
			},
			...over,
		};
	}

	const input = {
		orgId: "org-1",
		userId: "u-1",
		owner: BOT_USER,
		path: "acme/platform",
		token: "CANARY-pasted",
		checkerToken: "CANARY-person",
		now: NOW,
	};

	it("checks the account through the person's own token, then rotates the personal token and stores the replacement", async () => {
		const { saveGitlabBotCredential } = await import("@/lib/git/bot-token/store");
		const fetchImpl = routedFetch(botRoutes());
		const res = await saveGitlabBotCredential(input, fetchImpl);
		expect(res).toMatchObject({ ok: true, credential: { namespace: "acme/platform", kind: "gitlab_personal_token" } });
		// The bot's token goes in PRIVATE-TOKEN; the person's OAuth token only ever as a bearer.
		const calls = fetchImpl.mock.calls.map(([url, init]) => {
			const headers = new Headers(init.headers);
			return [`${init.method} ${url}`, headers.get("PRIVATE-TOKEN") ?? headers.get("authorization")];
		});
		expect(calls).toEqual([
			[`GET ${API}/personal_access_tokens/self`, "CANARY-pasted"],
			[`GET ${API}/user`, "Bearer CANARY-person"],
			[`GET ${API}/users/77`, "Bearer CANARY-person"],
			[`GET ${API}/groups/acme%2Fplatform/members/all/77`, "Bearer CANARY-person"],
			[`POST ${API}/personal_access_tokens/self/rotate`, "CANARY-pasted"],
		]);
		expect(inserted).toMatchObject({ token_kind: "gitlab_personal_token", token_id: "6", status: "active" });
		expect(sealedFields(inserted?.secret)).toEqual({ token: "CANARY-rotated" });
		expect(JSON.stringify(res)).not.toContain("CANARY");
	});

	it("reads the membership of a project when the path is not a group", async () => {
		const { saveGitlabBotCredential } = await import("@/lib/git/bot-token/store");
		const fetchImpl = routedFetch(
			botRoutes({
				[`GET ${API}/groups/acme%2Fplatform/members/all/77`]: { status: 404 },
				[`GET ${API}/projects/acme%2Fplatform/members/all/77`]: { status: 200, body: { access_level: 30 } },
			}),
		);
		expect(await saveGitlabBotCredential(input, fetchImpl)).toMatchObject({ ok: true });
	});

	it("refuses a token wider than read before rotating it, so the pasted token is untouched", async () => {
		const { saveGitlabBotCredential } = await import("@/lib/git/bot-token/store");
		const fetchImpl = routedFetch(
			botRoutes({
				[`GET ${API}/personal_access_tokens/self`]: {
					status: 200,
					body: { id: 5, user_id: 77, scopes: ["api", "read_repository", "self_rotate"], active: true },
				},
			}),
		);
		const res = await saveGitlabBotCredential(input, fetchImpl);
		expect(res).toMatchObject({ ok: false, field: "token" });
		expect(JSON.stringify(res)).toContain("did not change the token");
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(inserted).toBeNull();
	});

	it("refuses when the person has no GitLab connection to check the account with", async () => {
		const { saveGitlabBotCredential } = await import("@/lib/git/bot-token/store");
		const fetchImpl = routedFetch(botRoutes());
		const res = await saveGitlabBotCredential({ ...input, checkerToken: null }, fetchImpl);
		expect(res).toMatchObject({ ok: false, field: null });
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(inserted).toBeNull();
	});

	it("refuses the person's own account", async () => {
		const { saveGitlabBotCredential } = await import("@/lib/git/bot-token/store");
		const fetchImpl = routedFetch(botRoutes({ [`GET ${API}/user`]: { status: 200, body: { id: 77 } } }));
		const res = await saveGitlabBotCredential(input, fetchImpl);
		expect(res).toMatchObject({ ok: false, field: "token" });
		expect(JSON.stringify(res)).toContain("your own GitLab account");
		expect(inserted).toBeNull();
	});

	it("refuses an administrator of the GitLab instance", async () => {
		const { saveGitlabBotCredential } = await import("@/lib/git/bot-token/store");
		const fetchImpl = routedFetch(
			botRoutes({ [`GET ${API}/users/77`]: { status: 200, body: { id: 77, username: "root", state: "active", is_admin: true } } }),
		);
		const res = await saveGitlabBotCredential(input, fetchImpl);
		expect(res).toMatchObject({ ok: false, field: "token" });
		expect(JSON.stringify(res)).toContain("administrator");
	});

	it("refuses a blocked account", async () => {
		const { saveGitlabBotCredential } = await import("@/lib/git/bot-token/store");
		const fetchImpl = routedFetch(
			botRoutes({ [`GET ${API}/users/77`]: { status: 200, body: { id: 77, username: "bot", state: "blocked" } } }),
		);
		expect(await saveGitlabBotCredential(input, fetchImpl)).toMatchObject({ ok: false, field: "token" });
	});

	it.each([
		[50, "Maintainer or Owner"],
		[40, "Maintainer or Owner"],
		[10, "Guest"],
	])("refuses an account with access level %i (%s)", async (level, words) => {
		const { saveGitlabBotCredential } = await import("@/lib/git/bot-token/store");
		const fetchImpl = routedFetch(
			botRoutes({ [`GET ${API}/groups/acme%2Fplatform/members/all/77`]: { status: 200, body: { access_level: level } } }),
		);
		const res = await saveGitlabBotCredential(input, fetchImpl);
		expect(res).toMatchObject({ ok: false, field: "token" });
		expect(JSON.stringify(res)).toContain(words);
		expect(fetchImpl.mock.calls.some(([url]) => url.endsWith("/rotate"))).toBe(false);
		expect(inserted).toBeNull();
	});

	it("puts an account that is not a member under the namespace field", async () => {
		const { saveGitlabBotCredential } = await import("@/lib/git/bot-token/store");
		const fetchImpl = routedFetch(botRoutes({ [`GET ${API}/groups/acme%2Fplatform/members/all/77`]: { status: 404 } }));
		expect(await saveGitlabBotCredential(input, fetchImpl)).toMatchObject({ ok: false, field: "namespace" });
	});

	it("asks the person to reconnect when their own GitLab link is refused", async () => {
		const { saveGitlabBotCredential } = await import("@/lib/git/bot-token/store");
		const fetchImpl = routedFetch(botRoutes({ [`GET ${API}/user`]: { status: 401 } }));
		const res = await saveGitlabBotCredential(input, fetchImpl);
		expect(res).toMatchObject({ ok: false, field: null });
		expect(JSON.stringify(res)).toContain("Reconnect GitLab");
	});

	it("puts a revoked pasted token under the token field", async () => {
		const { saveGitlabBotCredential } = await import("@/lib/git/bot-token/store");
		const fetchImpl = routedFetch(botRoutes({ [`GET ${API}/personal_access_tokens/self`]: { status: 401 } }));
		expect(await saveGitlabBotCredential(input, fetchImpl)).toMatchObject({ ok: false, field: "token" });
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});
});

describe("saveBitbucketBotCredential", () => {
	const input = { orgId: "org-1", userId: "u-1", workspace: "Acme", clientId: "key", clientSecret: "CANARY-secret" };

	it("stores a Repositories: Read consumer that can read the workspace, its secret sealed", async () => {
		const { saveBitbucketBotCredential } = await import("@/lib/git/bot-token/store");
		const fetchImpl = scriptedFetch(
			{ status: 200, body: { access_token: "t", expires_in: 7200, scopes: "repository" } },
			{ status: 200, body: { values: [{ full_name: "acme/apps", is_private: true }] } },
		);
		const res = await saveBitbucketBotCredential(input, fetchImpl);
		expect(res).toMatchObject({ ok: true, credential: { namespace: "acme", kind: "bitbucket_oauth_consumer", clientId: "key" } });
		expect(fetchImpl.mock.calls[1][0]).toBe("https://api.bitbucket.org/2.0/repositories/acme?q=is_private%3Dtrue&pagelen=1");
		expect(sealedFields(inserted?.secret)).toEqual({ client_secret: "CANARY-secret" });
		expect(inserted).toMatchObject({ host: "bitbucket.org", client_id: "key" });
	});

	it("refuses a consumer with write access", async () => {
		const { saveBitbucketBotCredential } = await import("@/lib/git/bot-token/store");
		const res = await saveBitbucketBotCredential(
			input,
			scriptedFetch({ status: 200, body: { access_token: "t", expires_in: 7200, scopes: "repository repository:write" } }),
		);
		expect(res).toMatchObject({ ok: false, field: "clientId" });
		expect(inserted).toBeNull();
	});

	it("refuses a consumer that cannot read the named workspace", async () => {
		const { saveBitbucketBotCredential } = await import("@/lib/git/bot-token/store");
		const res = await saveBitbucketBotCredential(
			input,
			scriptedFetch({ status: 200, body: { access_token: "t", expires_in: 7200, scopes: "repository" } }, { status: 404 }),
		);
		expect(res).toMatchObject({ ok: false, field: "namespace" });
		expect(inserted).toBeNull();
	});

	it("refuses a consumer that sees no private repository of the workspace, though Bitbucket answers 200", async () => {
		const { saveBitbucketBotCredential } = await import("@/lib/git/bot-token/store");
		const res = await saveBitbucketBotCredential(
			input,
			scriptedFetch(
				{ status: 200, body: { access_token: "t", expires_in: 7200, scopes: "repository" } },
				{ status: 200, body: { values: [] } },
			),
		);
		expect(res).toMatchObject({ ok: false, field: "namespace" });
		expect(inserted).toBeNull();
	});

	it("puts a refused key or secret under the secret field", async () => {
		const { saveBitbucketBotCredential } = await import("@/lib/git/bot-token/store");
		expect(await saveBitbucketBotCredential(input, scriptedFetch({ status: 401 }))).toMatchObject({
			ok: false,
			field: "clientSecret",
		});
	});
});

describe("deleteGitBotCredential", () => {
	it("deletes a GitLab credential and revokes its token at the configured GitLab", async () => {
		const { deleteGitBotCredential } = await import("@/lib/git/bot-token/store");
		deletable = {
			id: "cred-1",
			provider: "gitlab",
			namespace: "acme",
			kind: "gitlab_group_token",
			host: "code.acme.example",
			secret: sealed({ token: "CANARY-stored" }),
		};
		const fetchImpl = scriptedFetch({ status: 204 });
		const removed = await deleteGitBotCredential("org-1", "cred-1", fetchImpl);
		expect(removed).toEqual({ id: "cred-1", provider: "gitlab", namespace: "acme", kind: "gitlab_group_token", revoked: true });
		expect(fetchImpl.mock.calls[0][0]).toBe("https://code.acme.example/api/v4/personal_access_tokens/self");
		expect(fetchImpl.mock.calls[0][1]).toMatchObject({ method: "DELETE", headers: { "PRIVATE-TOKEN": "CANARY-stored" } });
		expect(JSON.stringify(removed)).not.toContain("CANARY");
	});

	it("revokes a bot user's personal token through the same revoke-self endpoint", async () => {
		const { deleteGitBotCredential } = await import("@/lib/git/bot-token/store");
		deletable = {
			id: "cred-1",
			provider: "gitlab",
			namespace: "acme/platform",
			kind: "gitlab_personal_token",
			host: "code.acme.example",
			secret: sealed({ token: "CANARY-stored" }),
		};
		const fetchImpl = scriptedFetch({ status: 204 });
		expect(await deleteGitBotCredential("org-1", "cred-1", fetchImpl)).toMatchObject({
			kind: "gitlab_personal_token",
			revoked: true,
		});
		expect(fetchImpl.mock.calls[0][0]).toBe("https://code.acme.example/api/v4/personal_access_tokens/self");
		expect(fetchImpl.mock.calls[0][1]).toMatchObject({ method: "DELETE", headers: { "PRIVATE-TOKEN": "CANARY-stored" } });
	});

	it("still deletes when the revoke fails, and says so", async () => {
		const { deleteGitBotCredential } = await import("@/lib/git/bot-token/store");
		deletable = {
			id: "cred-1",
			provider: "gitlab",
			namespace: "acme",
			kind: "gitlab_group_token",
			host: "code.acme.example",
			secret: sealed({ token: "CANARY-stored" }),
		};
		const removed = await deleteGitBotCredential("org-1", "cred-1", scriptedFetch({ status: 401 }));
		expect(removed).toMatchObject({ id: "cred-1", revoked: false });
	});

	it("never sends a token to a GitLab host the console no longer points at", async () => {
		const { deleteGitBotCredential } = await import("@/lib/git/bot-token/store");
		deletable = {
			id: "cred-1",
			provider: "gitlab",
			namespace: "acme",
			kind: "gitlab_group_token",
			host: "old-gitlab.acme.example",
			secret: sealed({ token: "CANARY-stored" }),
		};
		const fetchImpl = scriptedFetch({ status: 204 });
		expect(await deleteGitBotCredential("org-1", "cred-1", fetchImpl)).toMatchObject({ revoked: false });
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("calls no API for a Bitbucket consumer", async () => {
		const { deleteGitBotCredential } = await import("@/lib/git/bot-token/store");
		deletable = {
			id: "cred-2",
			provider: "bitbucket",
			namespace: "acme",
			kind: "bitbucket_oauth_consumer",
			host: "bitbucket.org",
			secret: sealed({ client_secret: "CANARY-secret" }),
		};
		const fetchImpl = scriptedFetch({ status: 204 });
		expect(await deleteGitBotCredential("org-1", "cred-2", fetchImpl)).toMatchObject({ provider: "bitbucket", revoked: false });
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("answers null for a credential the org does not have", async () => {
		const { deleteGitBotCredential } = await import("@/lib/git/bot-token/store");
		expect(await deleteGitBotCredential("org-1", "missing", scriptedFetch({ status: 204 }))).toBeNull();
	});
});
