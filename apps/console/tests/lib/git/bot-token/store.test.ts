// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Pins saving a bot credential (#9434): a GitLab token is rotated before it is stored, so the copy the
// person pasted is never the one kept; a token whose scopes are wider than read is refused and its
// rotated replacement revoked; a Bitbucket consumer is stored only when it mints a Repositories: Read
// token that can read the named workspace. Every refusal names the form field it is about.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/config/auth", () => ({ getGitlabBaseUrl: () => "https://code.acme.example" }));

vi.mock("@/lib/crypto/secrets", () => ({
	encryptSecret: (fields: Record<string, string>) => ({ v: 1, iv: "", tag: "", data: JSON.stringify(fields) }),
}));

/** What the upsert was given. */
let inserted: Record<string, unknown> | null = null;

const fakeDb = {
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

describe("saveBitbucketBotCredential", () => {
	const input = { orgId: "org-1", userId: "u-1", workspace: "Acme", clientId: "key", clientSecret: "CANARY-secret" };

	it("stores a Repositories: Read consumer that can read the workspace, its secret sealed", async () => {
		const { saveBitbucketBotCredential } = await import("@/lib/git/bot-token/store");
		const fetchImpl = scriptedFetch(
			{ status: 200, body: { access_token: "t", expires_in: 7200, scopes: "repository" } },
			{ status: 200, body: { values: [] } },
		);
		const res = await saveBitbucketBotCredential(input, fetchImpl);
		expect(res).toMatchObject({ ok: true, credential: { namespace: "acme", kind: "bitbucket_oauth_consumer", clientId: "key" } });
		expect(fetchImpl.mock.calls[1][0]).toBe("https://api.bitbucket.org/2.0/repositories/acme?pagelen=1");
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

	it("puts a refused key or secret under the secret field", async () => {
		const { saveBitbucketBotCredential } = await import("@/lib/git/bot-token/store");
		expect(await saveBitbucketBotCredential(input, scriptedFetch({ status: 401 }))).toMatchObject({
			ok: false,
			field: "clientSecret",
		});
	});
});
