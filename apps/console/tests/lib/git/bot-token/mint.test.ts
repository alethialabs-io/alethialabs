// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Pins botReadTokenForOrg (#9434), the read token an org's GitLab or Bitbucket bot credential gives a
// repository: a GitLab token is served until it is due and rotated (under the credential's advisory
// lock) when it is, the rotated token is stored at once, outside the transaction, before it is served, a refused credential is marked revoked and never
// retried, a provider outage keeps the current token in service while it lasts, a credential wider than
// read access is never served, and a repository no credential covers is `not_connected`.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/config/auth", () => ({ getGitlabBaseUrl: () => "https://code.acme.example" }));

vi.mock("@/lib/observability/log", () => {
	const l = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => l };
	return { log: l };
});

/** Sealing is the identity here: the test reads what was stored. */
vi.mock("@/lib/crypto/secrets", () => ({
	encryptSecret: (fields: Record<string, string>) => ({ v: 1, iv: "", tag: "", data: JSON.stringify(fields) }),
	decryptSecret: (envelope: { data: string }) => JSON.parse(envelope.data),
}));

const findCoveringCredential = vi.fn();
vi.mock("@/lib/git/bot-token/store", () => ({
	findCoveringCredential: (...args: unknown[]) => findCoveringCredential(...args),
}));

/** The credential row the selects resolve to. */
let row: Record<string, unknown> | null = null;
/** Every `set(...)`, in order, and whether it ran inside the transaction. */
const writes: { values: Record<string, unknown>; inTx: boolean }[] = [];
/** Whether a transaction asked for the credential's advisory lock. */
let locked = false;
/** Whether the advisory lock is free when a transaction tries it. */
let lockFree = true;
/** How many writes outside the transaction fail before one succeeds. */
let outsideWriteFailures = 0;
/** Whether the transaction fails at commit, after its callback returned. */
let commitFails = false;

/** A drizzle stand-in for one table; `inTx` marks writes made through the transaction. */
function fakeDb(inTx: boolean) {
	return {
		select: () => ({
			from: () => ({
				where: () => ({
					limit: () => Promise.resolve(row ? [row] : []),
				}),
			}),
		}),
		execute: async () => {
			locked = true;
			return [{ locked: lockFree }];
		},
		update: () => ({
			set: (values: Record<string, unknown>) => ({
				where: () => {
					if (!inTx && outsideWriteFailures > 0) {
						outsideWriteFailures -= 1;
						return Promise.reject(new Error("connection reset"));
					}
					writes.push({ values, inTx });
					return Promise.resolve();
				},
			}),
		}),
		transaction: async <T>(cb: (tx: unknown) => Promise<T>) => {
			const result = await cb(fakeDb(true));
			if (commitFails) throw new Error("commit timed out");
			return result;
		},
	};
}
vi.mock("@/lib/db", () => ({ getServiceDb: () => fakeDb(false) }));

const GITLAB_REPO = "https://code.acme.example/acme/platform/apps.git";
const BITBUCKET_REPO = "https://bitbucket.org/acme/apps.git";
const NOW = new Date("2026-12-24T10:00:00Z");
const HOUR = 3_600_000;

/** A GitLab credential row last rotated `ageMs` before NOW. */
function gitlabRow(ageMs: number, overrides: Record<string, unknown> = {}) {
	return {
		secret: { v: 1, iv: "", tag: "", data: JSON.stringify({ token: "CANARY-current" }) },
		token_expires_at: new Date(NOW.getTime() + 6 * 24 * HOUR),
		rotated_at: new Date(NOW.getTime() - ageMs),
		status: "active",
		...overrides,
	};
}

/** A fetch answering `status` with `body`, recording calls. */
function fakeFetch(status: number, body: unknown = {}) {
	return vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body), { status }));
}

/** The fields an identity-sealed envelope holds, or null when `value` is not one. */
function sealedFields(value: unknown): unknown {
	return typeof value === "object" && value !== null && "data" in value && typeof value.data === "string"
		? JSON.parse(value.data)
		: null;
}

/** A GitLab rotation answer. */
const ROTATED = { id: 7, token: "CANARY-rotated", expires_at: "2026-12-31", scopes: ["read_repository", "self_rotate"] };

beforeEach(() => {
	vi.clearAllMocks();
	writes.length = 0;
	locked = false;
	lockFree = true;
	outsideWriteFailures = 0;
	commitFails = false;
	row = null;
	findCoveringCredential.mockResolvedValue({
		id: "cred-1",
		provider: "gitlab",
		namespace: "acme/platform",
		kind: "gitlab_group_token",
		status: "active",
	});
});

/** Mints for `repo` at NOW with `fetchImpl`. */
async function mint(repo: string, fetchImpl: ReturnType<typeof fakeFetch>) {
	const { botReadTokenForOrg } = await import("@/lib/git/bot-token/mint");
	return botReadTokenForOrg("org-1", repo, { now: NOW, fetchImpl });
}

describe("botReadTokenForOrg — GitLab", () => {
	it("serves the current token until it is due, with expires_at at the due time, and calls GitLab not at all", async () => {
		row = gitlabRow(2 * HOUR);
		const fetchImpl = fakeFetch(500);
		const res = await mint(GITLAB_REPO, fetchImpl);
		expect(res).toEqual({
			kind: "token",
			token: "CANARY-current",
			username: "oauth2",
			expiresAt: new Date(NOW.getTime() + 22 * HOUR),
		});
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(findCoveringCredential).toHaveBeenCalledWith("org-1", "gitlab", "code.acme.example", ["acme", "platform", "apps"]);
	});

	it("rotates a due token under the credential's lock, stores the new one at once, then serves it", async () => {
		row = gitlabRow(23 * HOUR + 40 * 60_000); // the refresher's renewal, 20 minutes before due
		const fetchImpl = fakeFetch(200, ROTATED);
		const res = await mint(GITLAB_REPO, fetchImpl);
		expect(res).toEqual({
			kind: "token",
			token: "CANARY-rotated",
			username: "oauth2",
			expiresAt: new Date(NOW.getTime() + 24 * HOUR),
		});
		expect(locked).toBe(true);
		const [url, init] = fetchImpl.mock.calls[0];
		expect(url).toBe("https://code.acme.example/api/v4/groups/acme%2Fplatform/access_tokens/self/rotate");
		expect(init.headers).toMatchObject({ "PRIVATE-TOKEN": "CANARY-current" });
		const stored = writes.find((w) => w.values.secret !== undefined);
		// Outside the transaction: durable before the transaction's own commit can fail.
		expect(stored?.inTx).toBe(false);
		expect(sealedFields(stored?.values.secret)).toEqual({ token: "CANARY-rotated" });
		expect(stored?.values).toMatchObject({ token_id: "7", rotated_at: NOW, last_error: null });
	});

	it("rotates a dedicated bot user's personal token through the personal self-rotate endpoint", async () => {
		findCoveringCredential.mockResolvedValue({
			id: "cred-1",
			provider: "gitlab",
			namespace: "acme/platform",
			kind: "gitlab_personal_token",
			status: "active",
		});
		row = gitlabRow(25 * HOUR);
		const fetchImpl = fakeFetch(200, ROTATED);
		expect(await mint(GITLAB_REPO, fetchImpl)).toMatchObject({ kind: "token", token: "CANARY-rotated", username: "oauth2" });
		const [url, init] = fetchImpl.mock.calls[0];
		expect(url).toBe("https://code.acme.example/api/v4/personal_access_tokens/self/rotate");
		expect(init.headers).toMatchObject({ "PRIVATE-TOKEN": "CANARY-current" });
		expect(sealedFields(writes.find((w) => w.values.secret !== undefined)?.values.secret)).toEqual({ token: "CANARY-rotated" });
	});

	it("rotates a credential never rotated by the console", async () => {
		row = gitlabRow(0, { rotated_at: null });
		const fetchImpl = fakeFetch(200, ROTATED);
		expect(await mint(GITLAB_REPO, fetchImpl)).toMatchObject({ kind: "token", token: "CANARY-rotated" });
	});

	it("marks a token GitLab refuses as revoked and serves nothing", async () => {
		row = gitlabRow(25 * HOUR);
		const res = await mint(GITLAB_REPO, fakeFetch(401));
		expect(res).toMatchObject({ kind: "failed", reason: "revoked" });
		expect(writes.at(-1)?.values).toMatchObject({ status: "revoked" });
		expect(JSON.stringify(res)).not.toContain("CANARY");
	});

	it("keeps the current token in service, briefly, while GitLab is down", async () => {
		row = gitlabRow(25 * HOUR);
		const res = await mint(GITLAB_REPO, fakeFetch(503));
		expect(res).toEqual({
			kind: "token",
			token: "CANARY-current",
			username: "oauth2",
			expiresAt: new Date(NOW.getTime() + 30 * 60_000),
		});
		expect(writes.at(-1)?.values.last_error).toEqual(expect.any(String));
		expect(writes.at(-1)?.values.status).toBeUndefined();
	});

	it("fails rather than serving a token about to expire while GitLab is down", async () => {
		row = gitlabRow(25 * HOUR, { token_expires_at: new Date(NOW.getTime() + 10 * 60_000) });
		expect(await mint(GITLAB_REPO, fakeFetch(503))).toMatchObject({ kind: "failed", reason: "unavailable" });
	});

	it("stores but never serves a rotated token with more than read access", async () => {
		row = gitlabRow(25 * HOUR);
		const res = await mint(GITLAB_REPO, fakeFetch(200, { ...ROTATED, scopes: ["read_repository", "self_rotate", "api"] }));
		expect(res).toMatchObject({ kind: "failed", reason: "scope_refused" });
		expect(writes.some((w) => w.values.secret !== undefined && !w.inTx)).toBe(true);
		// Marked revoked in the same write, so the next request — which finds the token freshly rotated
		// and not yet due — cannot serve it either.
		expect(writes.find((w) => w.values.secret !== undefined)?.values.status).toBe("revoked");
	});

	it("keeps the rotated token when the transaction then fails to commit", async () => {
		row = gitlabRow(25 * HOUR);
		commitFails = true;
		await expect(mint(GITLAB_REPO, fakeFetch(200, ROTATED))).rejects.toThrow("commit timed out");
		const stored = writes.find((w) => w.values.secret !== undefined);
		expect(stored?.inTx).toBe(false);
		expect(sealedFields(stored?.values.secret)).toEqual({ token: "CANARY-rotated" });
	});

	it("retries storing the rotated token, and still serves it", async () => {
		row = gitlabRow(25 * HOUR);
		outsideWriteFailures = 2;
		expect(await mint(GITLAB_REPO, fakeFetch(200, ROTATED))).toMatchObject({ kind: "token", token: "CANARY-rotated" });
		expect(sealedFields(writes.find((w) => w.values.secret !== undefined)?.values.secret)).toEqual({ token: "CANARY-rotated" });
	});

	it("never rotates while another mint holds the credential, and answers unavailable", async () => {
		row = gitlabRow(25 * HOUR);
		lockFree = false;
		const fetchImpl = fakeFetch(200, ROTATED);
		expect(await mint(GITLAB_REPO, fetchImpl)).toMatchObject({ kind: "failed", reason: "unavailable" });
		expect(locked).toBe(true);
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(writes).toEqual([]);
	});

	it("keeps the credential active after a rotation with exactly read access", async () => {
		row = gitlabRow(25 * HOUR);
		expect(await mint(GITLAB_REPO, fakeFetch(200, ROTATED))).toMatchObject({ kind: "token" });
		expect(writes.find((w) => w.values.secret !== undefined)?.values.status).toBe("active");
	});
});

describe("botReadTokenForOrg — Bitbucket", () => {
	beforeEach(() => {
		findCoveringCredential.mockResolvedValue({
			id: "cred-2",
			provider: "bitbucket",
			namespace: "acme",
			kind: "bitbucket_oauth_consumer",
			status: "active",
		});
		row = { client_id: "key", secret: { v: 1, iv: "", tag: "", data: JSON.stringify({ client_secret: "CANARY-secret" }) } };
	});

	it("mints a two-hour token from the workspace consumer", async () => {
		const fetchImpl = fakeFetch(200, { access_token: "CANARY-bb", expires_in: 7200, scopes: "repository" });
		const res = await mint(BITBUCKET_REPO, fetchImpl);
		expect(res).toEqual({
			kind: "token",
			token: "CANARY-bb",
			username: "x-token-auth",
			expiresAt: new Date(NOW.getTime() + 2 * HOUR),
		});
		expect(findCoveringCredential).toHaveBeenCalledWith("org-1", "bitbucket", "bitbucket.org", ["acme", "apps"]);
	});

	it("refuses a consumer whose permissions were widened after it was saved", async () => {
		const res = await mint(
			BITBUCKET_REPO,
			fakeFetch(200, { access_token: "CANARY-bb", expires_in: 7200, scopes: "repository repository:write" }),
		);
		expect(res).toMatchObject({ kind: "failed", reason: "scope_refused" });
		expect(JSON.stringify(res)).not.toContain("CANARY");
	});

	it("marks a consumer Bitbucket refuses as revoked", async () => {
		expect(await mint(BITBUCKET_REPO, fakeFetch(401))).toMatchObject({ kind: "failed", reason: "revoked" });
		expect(writes.at(-1)?.values).toMatchObject({ status: "revoked" });
	});
});

describe("botReadTokenForOrg — coverage", () => {
	it("answers not_connected when no credential covers the repository", async () => {
		findCoveringCredential.mockResolvedValue(null);
		expect(await mint(GITLAB_REPO, fakeFetch(200))).toEqual({ kind: "not_connected" });
	});

	it("never asks about a github.com repository or an unconfigured host", async () => {
		expect(await mint("https://github.com/acme/apps", fakeFetch(200))).toEqual({ kind: "not_connected" });
		expect(await mint("https://gitlab.example.org/acme/apps", fakeFetch(200))).toEqual({ kind: "not_connected" });
		expect(findCoveringCredential).not.toHaveBeenCalled();
	});

	it("does not call the provider for a revoked credential", async () => {
		findCoveringCredential.mockResolvedValue({
			id: "cred-1",
			provider: "gitlab",
			namespace: "acme/platform",
			kind: "gitlab_group_token",
			status: "revoked",
		});
		const fetchImpl = fakeFetch(200, ROTATED);
		expect(await mint(GITLAB_REPO, fetchImpl)).toMatchObject({ kind: "failed", reason: "revoked" });
		expect(fetchImpl).not.toHaveBeenCalled();
	});
});
