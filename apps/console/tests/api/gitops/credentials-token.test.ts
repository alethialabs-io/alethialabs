// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Pins POST /api/gitops/credentials/token (#9423), the in-cluster refresher's channel: each typed
// answer the refresher acts on, that the JWT is checked before anything about the binding's repos is
// said, that an unauthenticated refusal writes nothing on the binding, that a mint failure never
// falls back to any other credential, and that neither the minted token nor the JWT reaches a log.

import { beforeEach, describe, expect, it, vi } from "vitest";

const BINDING = "0b3c8f0e-5f7e-4d7c-9a51-2a1f4c7f9e10";
const REPO = "https://github.com/acme/apps";
const JWT = "eyJhbGciOiJSUzI1NiJ9.CANARY-jwt-payload.sig";
const MINTED = "CANARY-ghs-installation-token-41f2";

const verifyServiceAccountJwt = vi.fn();
vi.mock("@/lib/gitops/sa-jwt", () => ({
	JWKS_REREAD_WINDOW_MS: 60_000,
	readIssuerJwks: vi.fn(async () => ({ ok: false, reason: "not_managed" })),
	verifyServiceAccountJwt: (...args: unknown[]) => verifyServiceAccountJwt(...args),
}));

const githubReadTokenForOrg = vi.fn();
vi.mock("@/lib/git/runtime-token", () => ({
	githubReadTokenForOrg: (orgId: string, repoUrl: string) => githubReadTokenForOrg(orgId, repoUrl),
}));

/** The org's GitLab/Bitbucket bot credential (#9434). Only gitlab.com and bitbucket.org repos reach it. */
const botReadTokenForOrg = vi.fn();
vi.mock("@/lib/git/bot-token/mint", () => ({
	botProviderFor: (repo: string) =>
		repo.startsWith("https://gitlab.com/")
			? { provider: "gitlab", host: "gitlab.com" }
			: repo.startsWith("https://bitbucket.org/")
				? { provider: "bitbucket", host: "bitbucket.org" }
				: null,
	botReadTokenForOrg: (orgId: string, repo: string) => botReadTokenForOrg(orgId, repo),
}));

const checkRateLimit = vi.fn();
vi.mock("@/lib/rate-limit", () => ({
	checkRateLimit: (...args: unknown[]) => checkRateLimit(...args),
}));

const logCalls: unknown[] = [];
vi.mock("@/lib/observability/log", () => {
	const record = (...args: unknown[]) => {
		logCalls.push(args);
	};
	const l = { info: record, debug: record, warn: record, error: record, child: () => l };
	return { log: l };
});

/** The binding row the select resolves to; null = none. */
let bindingRow: Record<string, unknown> | null = null;
/** Every `set(...)` an update was called with. */
const updates: unknown[] = [];

const fakeDb = {
	select: () => ({
		from: () => ({
			where: () => ({ limit: () => Promise.resolve(bindingRow ? [bindingRow] : []) }),
		}),
	}),
	update: () => ({
		set: (values: unknown) => {
			updates.push(values);
			// Awaited bare, or with `.returning()` (recordRefresh): the binding it changed.
			return { where: () => Object.assign(Promise.resolve(), { returning: () => Promise.resolve(changedRows) }) };
		},
	}),
};
/** The rows recordRefresh's conditional UPDATE reports it changed. */
let changedRows: unknown[] = [];
vi.mock("@/lib/db", () => ({ getServiceDb: () => fakeDb }));
vi.mock("@/lib/alerts/gitops-credential-alerts", () => ({ applyRefreshOutcome: vi.fn() }));

/** A registered binding with recorded keys, bound to REPO. */
function seedBinding(overrides: Record<string, unknown> = {}) {
	bindingRow = {
		id: BINDING,
		org_id: "org-1",
		issuer: "https://oidc.eks.eu-west-1.amazonaws.com/id/ABC",
		subject: "system:serviceaccount:argocd:alethia-git-repo-token-0123456789ab",
		audience: "https://console.example.com/api/gitops",
		jwks: { keys: [{ kty: "RSA", kid: "a", n: "n", e: "AQAB" }] },
		repos: [REPO],
		...overrides,
	};
}

/** Calls the route as the refresher does. */
async function post(body: unknown = { binding_id: BINDING, repo: REPO }, auth: string | null = `Bearer ${JWT}`) {
	const { POST } = await import("@/app/api/gitops/credentials/token/route");
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (auth !== null) headers.authorization = auth;
	return POST(
		new Request("https://console.example.com/api/gitops/credentials/token", {
			method: "POST",
			headers,
			body: JSON.stringify(body),
		}),
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	changedRows = [];
	logCalls.length = 0;
	updates.length = 0;
	seedBinding();
	verifyServiceAccountJwt.mockResolvedValue({ ok: true, refreshedJwks: null });
	checkRateLimit.mockResolvedValue({ ok: true, remaining: 10 });
	githubReadTokenForOrg.mockResolvedValue({
		kind: "token",
		token: MINTED,
		expiresAt: new Date("2026-12-16T13:00:00Z"),
	});
});

/** The uniform pre-authentication refusal, as {@link answer} reads it. */
const UNAUTHORIZED = {
	status: 401,
	body: { code: "unauthorized", retryable: true, retry_after: 300 },
	retryAfter: "300",
};

/** The observable parts of a response: status, body and Retry-After. */
async function answer(res: Response): Promise<{ status: number; body: unknown; retryAfter: string | null }> {
	return { status: res.status, body: await res.json(), retryAfter: res.headers.get("retry-after") };
}

describe("POST /api/gitops/credentials/token", () => {
	it("mints a read token for the bound repo, under the binding's org, and records the refresh", async () => {
		const res = await post();
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			token: MINTED,
			expires_at: "2026-12-16T13:00:00.000Z",
			username: "x-access-token",
		});
		expect(githubReadTokenForOrg).toHaveBeenCalledWith("org-1", REPO);
		expect(updates).toContainEqual(expect.objectContaining({ last_refresh_error: null }));
	});

	it("refuses a request with no bearer as unauthorized, reading nothing", async () => {
		const res = await post(undefined, null);
		expect(await answer(res)).toEqual(UNAUTHORIZED);
		expect(verifyServiceAccountJwt).not.toHaveBeenCalled();
	});

	it("refuses a malformed body as invalid_request", async () => {
		const res = await post({ binding_id: "not-a-uuid", repo: REPO });
		expect(res.status).toBe(400);
	});

	// Before the caller is authenticated, the binding's state must not be observable: an unknown id, a
	// binding still waiting for the cluster's keys, and a token that does not verify all get the same
	// status, body and Retry-After — and each runs exactly one verification, so the work done does
	// not depend on the state either.
	it.each([
		["an unknown or deleted binding", () => {
			bindingRow = null;
		}],
		["a binding still waiting for the cluster's keys", () => {
			seedBinding({ issuer: null, jwks: null });
		}],
		["a token that does not verify", () => {
			verifyServiceAccountJwt.mockResolvedValue({ ok: false, code: "jwt_invalid", message: "m", refreshedJwks: null });
		}],
		["a token whose key cannot be found", () => {
			verifyServiceAccountJwt.mockResolvedValue({ ok: false, code: "jwks_stale", message: "m", refreshedJwks: null });
		}],
	])("answers %s with the one uniform refusal, minting and writing nothing", async (_label, arrange) => {
		arrange();
		const res = await post();
		expect(await answer(res)).toEqual(UNAUTHORIZED);
		expect(verifyServiceAccountJwt).toHaveBeenCalledTimes(1);
		expect(githubReadTokenForOrg).not.toHaveBeenCalled();
		expect(updates).toEqual([]);
	});

	it("verifies an unusable binding id against a decoy that never reaches the network", async () => {
		bindingRow = null;
		await post();
		const [, binding, fetchJwks] = verifyServiceAccountJwt.mock.calls[0] ?? [];
		expect(binding).toMatchObject({ issuer: "https://decoy.invalid/gitops" });
		expect(fetchJwks).toBeTypeOf("function");
		const { readIssuerJwks } = await import("@/lib/gitops/sa-jwt");
		expect(readIssuerJwks).not.toHaveBeenCalled();
	});

	it("logs why a refresher was refused before verification, naming only the binding id (#9434)", async () => {
		bindingRow = null;
		expect(await answer(await post())).toEqual(UNAUTHORIZED);
		seedBinding({ issuer: null, jwks: null });
		expect(await answer(await post())).toEqual(UNAUTHORIZED);
		const refusals = logCalls.filter(
			(c): c is [string, { binding_id: string; code: string }] =>
				Array.isArray(c) && c[0] === "gitops-token: refused a refresher token",
		);
		expect(refusals.map(([, f]) => f)).toEqual([
			{ binding_id: BINDING, code: "binding_unknown" },
			{ binding_id: BINDING, code: "keys_not_recorded" },
		]);
		expect(JSON.stringify(logCalls)).not.toContain(JWT);
	});

	it("checks the JWT before it says whether a repo is bound", async () => {
		verifyServiceAccountJwt.mockResolvedValue({ ok: false, code: "jwt_invalid", message: "m", refreshedJwks: null });
		const res = await post({ binding_id: BINDING, repo: "https://github.com/acme/other" });
		expect(res.status).toBe(401);
	});

	it("stores re-read keys when verification needed them", async () => {
		const fresh = { keys: [{ kty: "RSA", kid: "b", n: "n2", e: "AQAB" }] };
		verifyServiceAccountJwt.mockResolvedValue({ ok: true, refreshedJwks: fresh });
		await post();
		expect(updates).toContainEqual(expect.objectContaining({ jwks: fresh }));
	});

	it("refuses a repo the binding does not name with 403 repo_not_bound", async () => {
		const res = await post({ binding_id: BINDING, repo: "https://github.com/acme/other" });
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ code: "repo_not_bound", retryable: false });
		expect(githubReadTokenForOrg).not.toHaveBeenCalled();
	});

	it("a refusal that changes the recorded error raises the credential alert; a repeat raises nothing", async () => {
		const { applyRefreshOutcome } = await import("@/lib/alerts/gitops-credential-alerts");
		changedRows = [{ org_id: "org-1", environment_id: "env-1" }];
		await post({ binding_id: BINDING, repo: "https://github.com/acme/other" });
		expect(applyRefreshOutcome).toHaveBeenCalledWith({ orgId: "org-1", environmentId: "env-1", error: "repo_not_bound" });
		vi.mocked(applyRefreshOutcome).mockClear();
		changedRows = [];
		await post({ binding_id: BINDING, repo: "https://github.com/acme/other" });
		expect(applyRefreshOutcome).not.toHaveBeenCalled();
	});

	it("answers 429 when the binding's mint budget is spent", async () => {
		checkRateLimit.mockResolvedValue({ ok: false, remaining: 0 });
		const res = await post();
		expect(res.status).toBe(429);
		expect(githubReadTokenForOrg).not.toHaveBeenCalled();
	});

	it("answers 403 repo_not_installed when the App no longer lists the repo", async () => {
		githubReadTokenForOrg.mockResolvedValue({ kind: "not_installed" });
		const res = await post();
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ code: "repo_not_installed", retryable: false });
		expect(updates).toContainEqual({ last_refresh_error: "repo_not_installed" });
	});

	it.each([
		["unavailable", 503, "mint_unavailable", true],
		["rate_limited", 503, "mint_unavailable", true],
		["permission_denied", 403, "installation_refused", false],
		["not_found", 403, "installation_refused", false],
		["conflict", 502, "mint_failed", false],
	])("maps a %s mint failure to %i %s, with no other credential", async (reason, status, code, retryable) => {
		githubReadTokenForOrg.mockResolvedValue({ kind: "failed", reason, message: "GitHub said no" });
		const res = await post();
		expect(res.status).toBe(status);
		const body = await res.json();
		expect(body).toMatchObject({ code, retryable });
		expect(body).not.toHaveProperty("token");
	});

	it("never logs the minted token or the JWT", async () => {
		await post();
		githubReadTokenForOrg.mockResolvedValue({ kind: "failed", reason: "unavailable", message: "GitHub 503" });
		await post();
		verifyServiceAccountJwt.mockResolvedValue({ ok: false, code: "jwt_invalid", message: "m", refreshedJwks: null });
		await post();
		const logged = JSON.stringify(logCalls);
		expect(logCalls.length).toBeGreaterThan(0);
		expect(logged).not.toContain(MINTED);
		expect(logged).not.toContain("CANARY-jwt-payload");
	});
});

describe("POST /api/gitops/credentials/token — GitLab and Bitbucket bot credentials (#9434)", () => {
	const GITLAB = "https://gitlab.com/acme/apps";
	const BITBUCKET = "https://bitbucket.org/acme/apps";
	const BOT = "CANARY-bot-token-9434";

	it.each([
		[GITLAB, "oauth2"],
		[BITBUCKET, "x-token-auth"],
	])("serves %s from the org's bot credential with that provider's username", async (repo, username) => {
		seedBinding({ repos: [repo] });
		botReadTokenForOrg.mockResolvedValue({ kind: "token", token: BOT, username, expiresAt: new Date("2026-12-25T10:00:00Z") });
		const res = await post({ binding_id: BINDING, repo });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ token: BOT, expires_at: "2026-12-25T10:00:00.000Z", username });
		expect(botReadTokenForOrg).toHaveBeenCalledWith("org-1", repo);
		expect(githubReadTokenForOrg).not.toHaveBeenCalled();
		expect(updates).toContainEqual(expect.objectContaining({ last_refresh_error: null }));
	});

	it.each([
		[{ kind: "not_connected" }, 403, "bot_not_connected", false],
		[{ kind: "failed", reason: "revoked", message: "m" }, 403, "bot_credential_revoked", false],
		[{ kind: "failed", reason: "scope_refused", message: "m" }, 403, "bot_scope_refused", false],
		[{ kind: "failed", reason: "refused", message: "m" }, 403, "bot_credential_refused", false],
		[{ kind: "failed", reason: "unavailable", message: "m" }, 503, "mint_unavailable", true],
		[{ kind: "failed", reason: "failed", message: "m" }, 502, "mint_failed", false],
	])("answers %j as %i %s and records it on the binding", async (outcome, status, code, retryable) => {
		seedBinding({ repos: [GITLAB] });
		botReadTokenForOrg.mockResolvedValue(outcome);
		const res = await post({ binding_id: BINDING, repo: GITLAB });
		expect(res.status).toBe(status);
		expect(await res.json()).toMatchObject({ code, retryable });
		expect(updates).toContainEqual({ last_refresh_error: code });
	});

	it("still refuses a GitLab repo the binding does not name, before asking the bot", async () => {
		seedBinding({ repos: [GITLAB] });
		const res = await post({ binding_id: BINDING, repo: BITBUCKET });
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ code: "repo_not_bound" });
		expect(botReadTokenForOrg).not.toHaveBeenCalled();
	});
});
