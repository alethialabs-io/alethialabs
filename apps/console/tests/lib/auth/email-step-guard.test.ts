// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// The email step's limits on Better Auth's code routes (lib/auth/email-step-guard.ts), run through
// the REAL Better Auth pipeline the way tests/lib/auth/sign-in-code-send-failure.test.ts does: the
// installed better-auth, the real emailOTP plugin and hook dispatch, an in-memory adapter, driven
// through `auth.handler` with real Requests. Limits are counted in the in-memory stand-in for
// lib/rate-limit.ts.
//
// Every request comes from its own client address, so Better Auth's per-address-and-path limiter
// never fires here: what is measured is the per-email-address bound the guard adds.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	send: vi.fn<(to: string, code: string) => Promise<void>>(async () => {}),
	db: {} as Record<string, Record<string, unknown>[]>,
	limitsOn: true,
}));

vi.mock("server-only", () => ({}));
vi.mock("better-auth/adapters/drizzle", async () => {
	const { memoryAdapter } = await import("better-auth/adapters/memory");
	return { drizzleAdapter: vi.fn(() => memoryAdapter(h.db)) };
});
vi.mock("better-auth/next-js", () => ({ nextCookies: vi.fn(() => ({ id: "next-cookies" })) }));
vi.mock("@better-auth/mcp", () => ({ mcp: vi.fn(() => ({ id: "mcp" })) }));
vi.mock("@better-auth/cimd", () => ({ cimd: vi.fn(() => ({ id: "cimd" })) }));
vi.mock("@better-auth/cimd/node", () => ({ fetchClientMetadataResource: vi.fn() }));
vi.mock("@/lib/config/auth", () => ({
	getAuthConfig: vi.fn(() => ({
		secret: "test-secret-test-secret-test-secret-0123",
		baseURL: "https://app.test",
		trustedIpHeader: "cf-connecting-ip",
		providers: {},
	})),
	getGitlabBaseUrl: vi.fn(() => "https://gitlab.example.com"),
	// Read at call time by the guard; Better Auth's own limiter reads it once at construction.
	getAuthRateLimit: vi.fn(() => ({ enabled: h.limitsOn, storage: "memory", window: 60, max: 1000 })),
	getSignupChallengeConfig: vi.fn(() => null),
}));
vi.mock("@/lib/rate-limit", async () =>
	(await import("@/tests/fixtures/memory-rate-limit")).memoryRateLimitModule(),
);
vi.mock("@/lib/auth/plugins", () => ({ getAuthPlugins: vi.fn(() => []) }));
vi.mock("@/lib/authz/grants", () => ({ ensureMemberGrant: vi.fn(async () => {}) }));
vi.mock("@/lib/auth/onboarding", () => ({ provisionPrimaryOrg: vi.fn(async () => {}) }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(() => ({})) }));
vi.mock("@/lib/email/auth-email", () => ({
	sendSignInCodeEmail: (to: string, code: string) => h.send(to, code),
}));
vi.mock("@/lib/email/notify-email", () => ({ sendWelcomeEmail: vi.fn(async () => {}) }));

import { auth } from "@/lib/auth/index";
import { EMAIL_STEP_LIMITS, EMAIL_STEP_RATE_LIMITED, EMAIL_STEP_WINDOW_MS } from "@/lib/auth/email-step-limits";

const KNOWN = "known@example.com";
const UNKNOWN = "nobody@example.com";

let clientCounter = 0;

/** POSTs `body` to an auth route from a client address no earlier request used. */
async function post(path: string, body: Record<string, string>): Promise<Response> {
	clientCounter += 1;
	return auth.handler(
		new Request(`https://app.test/api/auth${path}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: "https://app.test",
				"cf-connecting-ip": `10.${(clientCounter >> 16) & 255}.${(clientCounter >> 8) & 255}.${clientCounter & 255}`,
			},
			body: JSON.stringify(body),
		}),
	);
}

/** Asks for a code for `email` of `type`, as the sign-in form does. */
function requestCode(email: string, type = "sign-in"): Promise<Response> {
	return post("/email-otp/send-verification-otp", { email, type });
}

/** Tries a (wrong) code for `email`. */
function tryCode(email: string): Promise<Response> {
	return post("/sign-in/email-otp", { email, otp: "000000" });
}

/** A response's status and body, for comparing two answers whole. */
async function answer(res: Response): Promise<{ status: number; body: unknown }> {
	return { status: res.status, body: await res.json() };
}

let windowIndex = 0;

beforeEach(() => {
	h.limitsOn = true;
	vi.useFakeTimers({ toFake: ["Date"] });
	windowIndex += 4;
	vi.setSystemTime(new Date(Date.UTC(2027, 0, 1) + windowIndex * EMAIL_STEP_WINDOW_MS));
	for (const key of Object.keys(h.db)) delete h.db[key];
	Object.assign(h.db, {
		user: [
			{
				id: "u-known",
				email: KNOWN,
				name: "Known",
				emailVerified: true,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		],
		session: [],
		account: [],
		verification: [],
		rateLimit: [],
	});
	h.send.mockReset();
	h.send.mockResolvedValue(undefined);
});

afterEach(() => {
	vi.useRealTimers();
});

describe("sending a sign-in code", () => {
	const limit = EMAIL_STEP_LIMITS["send-address"];

	it("refuses an address over its limit, from any client address, and sends nothing", async () => {
		for (let i = 0; i < limit; i++) expect((await requestCode(KNOWN)).status).toBe(200);
		h.send.mockClear();

		const res = await requestCode(KNOWN);

		expect(res.status).toBe(429);
		expect(await res.json()).toMatchObject({ code: EMAIL_STEP_RATE_LIMITED });
		expect(h.send).not.toHaveBeenCalled();
	});

	it("answers a registered and an unregistered address the same, under and over the limit", async () => {
		for (let i = 0; i < limit; i++) {
			expect(await answer(await requestCode(UNKNOWN))).toEqual(await answer(await requestCode(KNOWN)));
		}
		const known = await answer(await requestCode(KNOWN));
		const unknown = await answer(await requestCode(UNKNOWN));

		expect(known.status).toBe(429);
		expect(unknown).toEqual(known);
	});

	it("keeps one address's limit from touching another", async () => {
		for (let i = 0; i < limit; i++) await requestCode(KNOWN);
		expect((await requestCode(KNOWN)).status).toBe(429);

		expect((await requestCode("other@example.com")).status).toBe(200);
	});

	it("admits the address again once the window has passed", async () => {
		for (let i = 0; i < limit; i++) await requestCode(KNOWN);
		expect((await requestCode(KNOWN)).status).toBe(429);

		vi.setSystemTime(new Date(Date.now() + EMAIL_STEP_WINDOW_MS));

		expect((await requestCode(KNOWN)).status).toBe(200);
	});

	it("applies no per-address limit when the auth rate limit is switched off", async () => {
		h.limitsOn = false;
		for (let i = 0; i < limit * 2; i++) expect((await requestCode(KNOWN)).status).toBe(200);
	});

	it("serves only the sign-in code, answering every other type the same for any address", async () => {
		for (const type of ["email-verification", "forget-password"]) {
			const known = await answer(await requestCode(KNOWN, type));
			const unknown = await answer(await requestCode(UNKNOWN, type));

			expect(known.status).toBe(400);
			expect(unknown).toEqual(known);
		}
		expect(h.send).not.toHaveBeenCalled();
	});
});

describe("checking a sign-in code", () => {
	const limit = EMAIL_STEP_LIMITS["verify-address"];

	it("refuses checks for an address over its limit, the same for any address", async () => {
		for (let i = 0; i < limit; i++) {
			expect((await tryCode(KNOWN)).status).not.toBe(429);
			expect((await tryCode(UNKNOWN)).status).not.toBe(429);
		}
		const known = await answer(await tryCode(KNOWN));
		const unknown = await answer(await tryCode(UNKNOWN));

		expect(known.status).toBe(429);
		expect(known.body).toMatchObject({ code: EMAIL_STEP_RATE_LIMITED });
		expect(unknown).toEqual(known);
		expect((await tryCode("other@example.com")).status).not.toBe(429);
	});

	it("admits checks again once the window has passed", async () => {
		for (let i = 0; i < limit; i++) await tryCode(KNOWN);
		expect((await tryCode(KNOWN)).status).toBe(429);

		vi.setSystemTime(new Date(Date.now() + EMAIL_STEP_WINDOW_MS));

		expect((await tryCode(KNOWN)).status).not.toBe(429);
	});
});

describe("email-code routes the console does not use", () => {
	it.each([
		"/email-otp/check-verification-otp",
		"/email-otp/request-password-reset",
		"/forget-password/email-otp",
		"/email-otp/reset-password",
		"/email-otp/request-email-change",
		"/email-otp/change-email",
	])("does not serve %s", async (path) => {
		const res = await post(path, { email: KNOWN, otp: "000000", type: "sign-in", newEmail: "n@example.com", password: "x".repeat(12) });

		expect(res.status).toBe(404);
		expect(h.send).not.toHaveBeenCalled();
	});
});
