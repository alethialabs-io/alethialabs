// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node
// (jose's `instanceof Uint8Array` checks run in the Node realm.)

// The session that approved a CLI device login travels with the credential (EDN-S4b; editions
// identity spec §3.9): the approval route records it on `cli_logins.approving_session_id`, the
// exchange (which deletes that row) signs it into both tokens, and the refresh carries it into every
// access token it mints. The per-use check (cli-per-use.test.ts) reads it from there.

import * as jose from "jose";
import { beforeEach, describe, expect, it, vi } from "vitest";

const SESSION = "5e7a9c1b-3d5f-4a7c-9e1b-6d8f0a2c4e6b";
const USER = "0c8f6a4e-3a0b-4c9e-8a43-5d1f2e9b7c10";
const DEVICE_CODE = "2f1c8c1e-7a4b-4d2e-9a3f-0b5c6d7e8f90";
const USER_CODE = "BCDF-GHJK";
const SECRET = "test-cli-jwt-secret";

vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()) }));
vi.mock("@/lib/rate-limit", async () =>
	(await import("@/tests/fixtures/memory-rate-limit")).memoryRateLimitModule(),
);
vi.mock("@/lib/auth", () => ({
	auth: {
		api: {
			getSession: vi.fn(),
			listUserAccounts: vi.fn(async () => []),
			getAccessToken: vi.fn(),
		},
	},
}));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));

import { POST as EXCHANGE } from "@/app/api/auth/cli/exchange/route";
import { POST as GENERATE } from "@/app/api/auth/cli/generate/route";
import { POST as REFRESH } from "@/app/api/auth/cli/refresh/route";
import { auth } from "@/lib/auth";
import { approvingSessionClaims, approvingSessionIdOf, CLI_APPROVING_SESSION_CLAIM } from "@/lib/auth/cli-device-code";
import { getServiceDb } from "@/lib/db";

/**
 * A drizzle-like chain: every builder returns the chain, and each `await` resolves to the next
 * queued result. Records what was written.
 */
function fakeDb() {
	const queue: unknown[][] = [];
	const written = { values: [] as unknown[], conflictSets: [] as unknown[] };
	const db: Record<string, unknown> = {};
	Object.assign(db, {
		select: () => db,
		from: () => db,
		where: () => db,
		limit: () => db,
		delete: () => db,
		returning: () => db,
		insert: () => db,
		values: (v: unknown) => {
			written.values.push(v);
			return db;
		},
		onConflictDoUpdate: (c: { set: unknown }) => {
			written.conflictSets.push(c.set);
			return db;
		},
		then: (resolve: (v: unknown) => void) => resolve(queue.length ? queue.shift() : []),
	});
	return { db, queue, written };
}

let fake: ReturnType<typeof fakeDb>;

/** A POST with a JSON body. */
function post(path: string, body: unknown): Request {
	return new Request(`https://console.local${path}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

/** The claims of a token the routes signed. */
async function claimsOf(token: unknown): Promise<jose.JWTPayload> {
	if (typeof token !== "string") throw new Error("no token");
	return (await jose.jwtVerify(token, new TextEncoder().encode(SECRET))).payload;
}

beforeEach(() => {
	process.env.CLI_JWT_SECRET = SECRET;
	fake = fakeDb();
	vi.mocked(getServiceDb).mockReturnValue(fake.db as never);
	vi.mocked(auth.api.getSession).mockResolvedValue({
		user: { id: USER },
		session: { id: SESSION },
	} as never);
});

describe("approval records the approving session", () => {
	it("writes it on the row, on insert and on the conflict update", async () => {
		fake.queue.push([], [], [{ profile_id: USER }]);
		const res = await GENERATE(post("/api/auth/cli/generate", { device_code: DEVICE_CODE, user_code: USER_CODE }));
		expect(res.status).toBe(200);
		expect(fake.written.values[0]).toMatchObject({ approving_session_id: SESSION });
		expect(fake.written.conflictSets[0]).toMatchObject({ approving_session_id: SESSION });
	});
});

describe("the exchange signs it into both tokens", () => {
	it("carries the row's approving session into the access and the refresh token", async () => {
		fake.queue.push(
			[
				{
					profile_id: USER,
					verification_code: null,
					expires_at: new Date(Date.now() + 60_000),
					created_at: new Date(),
					approving_session_id: SESSION,
				},
			],
			[{ email: "member@example.com" }],
		);
		const res = await EXCHANGE(post("/api/auth/cli/exchange", { device_code: DEVICE_CODE }));
		expect(res.status).toBe(200);
		const body: { access_token?: unknown; refresh_token?: unknown } = await res.json();
		expect((await claimsOf(body.access_token))[CLI_APPROVING_SESSION_CLAIM]).toBe(SESSION);
		expect((await claimsOf(body.refresh_token))[CLI_APPROVING_SESSION_CLAIM]).toBe(SESSION);
	});

	it("signs no claim for a login approved before the column existed", async () => {
		fake.queue.push(
			[
				{
					profile_id: USER,
					verification_code: null,
					expires_at: new Date(Date.now() + 60_000),
					created_at: new Date(),
					approving_session_id: null,
				},
			],
			[{ email: "member@example.com" }],
		);
		const res = await EXCHANGE(post("/api/auth/cli/exchange", { device_code: DEVICE_CODE }));
		const body: { access_token?: unknown } = await res.json();
		expect(await claimsOf(body.access_token)).not.toHaveProperty(CLI_APPROVING_SESSION_CLAIM);
	});
});

describe("the refresh carries it into every access token", () => {
	/** A refresh token as the exchange signs it. */
	async function refreshToken(claims: Record<string, unknown>): Promise<string> {
		return new jose.SignJWT({ sub: USER, type: "refresh", ...claims })
			.setProtectedHeader({ alg: "HS256" })
			.setIssuedAt()
			.setIssuer("urn:example:issuer")
			.setAudience("urn:example:audience")
			.setExpirationTime("90d")
			.sign(new TextEncoder().encode(SECRET));
	}

	it("keeps the approving session", async () => {
		const res = await REFRESH(post("/api/auth/cli/refresh", { refresh_token: await refreshToken(approvingSessionClaims(SESSION)) }));
		const body: { access_token?: unknown } = await res.json();
		expect(approvingSessionIdOf(await claimsOf(body.access_token))).toBe(SESSION);
	});

	it("adds none to a refresh token that has none", async () => {
		const res = await REFRESH(post("/api/auth/cli/refresh", { refresh_token: await refreshToken({}) }));
		const body: { access_token?: unknown } = await res.json();
		expect(approvingSessionIdOf(await claimsOf(body.access_token))).toBeNull();
	});
});

describe("the claim", () => {
	it("is read only when it holds a session id", () => {
		expect(approvingSessionIdOf({ [CLI_APPROVING_SESSION_CLAIM]: SESSION })).toBe(SESSION);
		expect(approvingSessionIdOf({ [CLI_APPROVING_SESSION_CLAIM]: "not-a-session" })).toBeNull();
		expect(approvingSessionIdOf({ [CLI_APPROVING_SESSION_CLAIM]: 42 })).toBeNull();
		expect(approvingSessionIdOf({})).toBeNull();
		expect(approvingSessionClaims(null)).toEqual({});
		expect(approvingSessionClaims("not-a-session")).toEqual({});
	});
});
