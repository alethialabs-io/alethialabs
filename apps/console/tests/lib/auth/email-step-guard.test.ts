// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// The email step's limits on Better Auth's code routes (lib/auth/email-step-guard.ts), run through
// the REAL Better Auth pipeline the way tests/lib/auth/sign-in-code-send-failure.test.ts does: the
// installed better-auth, the real emailOTP plugin and hook dispatch, an in-memory adapter, driven
// through `auth.handler` with real Requests. Limits are counted in the in-memory stand-in for
// lib/rate-limit.ts.
//
// Better Auth's own per-client-address limiter is set out of reach here, so what is measured is
// only what the guard adds. Requests name their client address, because the guard's buckets are
// keyed on it.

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
	getAuthRateLimit: vi.fn(() => ({
		enabled: h.limitsOn,
		storage: "memory",
		window: 60,
		max: 100_000,
		customRules: {
			"/sign-in/email-otp": { window: 60, max: 100_000 },
			"/email-otp/send-verification-otp": { window: 60, max: 100_000 },
		},
	})),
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
/** The account owner's client address. */
const OWNER_IP = "203.0.113.7";

/** POSTs `body` to an auth route from client address `ip`. */
async function post(path: string, body: Record<string, string>, ip: string): Promise<Response> {
	return auth.handler(
		new Request(`https://app.test/api/auth${path}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: "https://app.test",
				"cf-connecting-ip": ip,
			},
			body: JSON.stringify(body),
		}),
	);
}

/** Asks for a code for `email` of `type` from `ip`, as the sign-in and step-up forms do. */
function requestCode(email: string, ip = OWNER_IP, type = "sign-in"): Promise<Response> {
	return post("/email-otp/send-verification-otp", { email, type }, ip);
}

/** Tries code `otp` for `email` from `ip`. */
function tryCode(email: string, ip = OWNER_IP, otp = "000000"): Promise<Response> {
	return post("/sign-in/email-otp", { email, otp }, ip);
}

/** The code most recently emailed to `email`. */
function lastCodeFor(email: string): string {
	const call = [...h.send.mock.calls].reverse().find(([to]) => to === email);
	if (call === undefined) throw new Error(`no code was sent to ${email}`);
	return call[1];
}

/** An IPv4 address on its own network, numbered `n`. */
function otherNetwork(n: number): string {
	return `198.51.${(n >> 8) & 255}.${n & 255}`;
}

/** A response's status and body, for comparing two answers whole. */
async function answer(res: Response): Promise<{ status: number; body: unknown }> {
	return { status: res.status, body: await res.json() };
}

let windowIndex = 0;

beforeEach(() => {
	h.limitsOn = true;
	vi.useFakeTimers({ toFake: ["Date"] });
	windowIndex += 96; // a day per test: no test reaches another's windows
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
	const perAddressNetwork = EMAIL_STEP_LIMITS["send-address-network"];
	const perMailbox = EMAIL_STEP_LIMITS["send-mailbox"];
	const perNetwork = EMAIL_STEP_LIMITS["send-network"];

	it("refuses an address over its limit on one network, and sends nothing", async () => {
		for (let i = 0; i < perAddressNetwork; i++) expect((await requestCode(KNOWN)).status).toBe(200);
		h.send.mockClear();

		const res = await requestCode(KNOWN);

		expect(res.status).toBe(429);
		expect(await res.json()).toMatchObject({ code: EMAIL_STEP_RATE_LIMITED });
		expect(h.send).not.toHaveBeenCalled();
	});

	it("still sends the owner a code while another network is over the limit for the address", async () => {
		const attacker = otherNetwork(1);
		for (let i = 0; i <= perAddressNetwork; i++) await requestCode(KNOWN, attacker);
		expect((await requestCode(KNOWN, attacker)).status).toBe(429);

		expect((await requestCode(KNOWN, OWNER_IP)).status).toBe(200);
	});

	it("bounds one mailbox across networks, +tags and Gmail dots at a higher ceiling", async () => {
		for (let i = 0; i < perMailbox; i++) {
			const variant = i % 2 === 0 ? `in.box+${i}@gmail.com` : `inbox+${i}@googlemail.com`;
			expect((await requestCode(variant, otherNetwork(i + 1))).status).toBe(200);
		}
		expect((await requestCode("i.n.b.o.x@gmail.com", otherNetwork(500))).status).toBe(429);
		expect((await requestCode("someone-else@gmail.com", otherNetwork(500))).status).toBe(200);
	});

	it("re-sends the owner's live code while other networks hammer the address", async () => {
		expect((await requestCode(KNOWN)).status).toBe(200);
		const code = lastCodeFor(KNOWN);
		for (let i = 0; i < perMailbox * 2; i++) {
			vi.setSystemTime(new Date(Date.now() + 1000));
			expect((await requestCode(KNOWN, otherNetwork(100 + i))).status).toBe(200);
		}
		h.send.mockClear();

		expect((await requestCode(KNOWN)).status).toBe(200);
		expect(lastCodeFor(KNOWN)).toBe(code);
		expect((await tryCode(KNOWN, OWNER_IP, code)).status).toBe(200);
	});

	it("bounds the new codes, and so the wrong guesses, on one address per hour", async () => {
		const perHour = EMAIL_STEP_LIMITS["new-code-address"];
		const minted = new Set<string>();
		let wrongGuessesOnRealCodes = 0;
		// Each round: a fresh network asks for a code, then spends its three guesses on it.
		for (let round = 0; round < perHour * 3; round++) {
			vi.setSystemTime(new Date(Date.now() + 1000));
			const net = otherNetwork(300 + round);
			const sent = await requestCode(KNOWN, net);
			if (sent.status !== 200) continue;
			minted.add(lastCodeFor(KNOWN));
			for (let g = 0; g < 3; g++) {
				const res = await tryCode(KNOWN, net);
				const body: unknown = await res.json();
				if (res.status === 400 && JSON.stringify(body).includes("INVALID_OTP")) wrongGuessesOnRealCodes += 1;
			}
		}

		expect(minted.size).toBeLessThanOrEqual(perHour);
		expect(wrongGuessesOnRealCodes).toBeLessThanOrEqual(perHour * 3);

		// A trailing hour later it mints again.
		vi.setSystemTime(new Date(Date.now() + 2 * 60 * 60 * 1000));
		h.send.mockClear();
		expect((await requestCode(KNOWN, otherNetwork(900))).status).toBe(200);
		expect(h.send).toHaveBeenCalledTimes(1);
	});

	it("charges a code minted because the live one expired, and voids one over budget unsent", async () => {
		const perHour = EMAIL_STEP_LIMITS["new-code-address"];
		// Codes used up by wrong guesses, then one left to lapse: each next request mints.
		for (let round = 0; round < perHour - 1; round++) {
			vi.setSystemTime(new Date(Date.now() + 1000));
			const net = otherNetwork(1000 + round);
			await requestCode(KNOWN, net);
			for (let g = 0; g < 3; g++) await tryCode(KNOWN, net);
		}
		await requestCode(KNOWN, otherNetwork(1099));
		expect(h.send).toHaveBeenCalledTimes(perHour);
		// The live code expires before the next request: that request mints, and is charged.
		vi.setSystemTime(new Date(Date.now() + 10 * 60 * 1000 + 1000));
		h.send.mockClear();

		const res = await requestCode(KNOWN, otherNetwork(1100));

		expect(res.status).toBe(429);
		expect(await res.json()).toMatchObject({ code: EMAIL_STEP_RATE_LIMITED });
		expect(h.send).not.toHaveBeenCalled();
		expect(h.db.verification?.filter((v) => String(v.identifier).endsWith(KNOWN)) ?? []).toHaveLength(0);
	});

	it("counts the trailing hour, so a budget spent before the hour turns is not spent again after it", async () => {
		const perHour = EMAIL_STEP_LIMITS["new-code-address"];
		// The last minutes of one hour.
		vi.setSystemTime(new Date(Date.now() + 50 * 60 * 1000));
		for (let round = 0; round < perHour; round++) {
			vi.setSystemTime(new Date(Date.now() + 1000));
			const net = otherNetwork(1200 + round);
			expect((await requestCode(KNOWN, net)).status).toBe(200);
			for (let g = 0; g < 3; g++) await tryCode(KNOWN, net);
		}
		// Just after the hour turns: still the same trailing hour.
		vi.setSystemTime(new Date(Date.now() + 11 * 60 * 1000));
		expect((await requestCode(KNOWN, otherNetwork(1300))).status).toBe(429);
	});

	it("still mints the owner a code on a network they signed in from, once unfamiliar networks spent theirs", async () => {
		const perHour = EMAIL_STEP_LIMITS["new-code-address"];
		// The owner has signed in from their network before.
		await requestCode(KNOWN);
		expect((await tryCode(KNOWN, OWNER_IP, lastCodeFor(KNOWN))).status).toBe(200);

		// Unfamiliar networks mint and burn codes until their shared budget is spent.
		for (let round = 0; round < perHour; round++) {
			vi.setSystemTime(new Date(Date.now() + 1000));
			const net = otherNetwork(600 + round);
			expect((await requestCode(KNOWN, net)).status).toBe(200);
			for (let g = 0; g < 3; g++) await tryCode(KNOWN, net);
		}
		vi.setSystemTime(new Date(Date.now() + 1000));
		expect((await requestCode(KNOWN, otherNetwork(700))).status).toBe(429);

		// The owner, on their own network, gets a fresh code and signs in with it.
		h.send.mockClear();
		expect((await requestCode(KNOWN)).status).toBe(200);
		expect((await tryCode(KNOWN, OWNER_IP, lastCodeFor(KNOWN))).status).toBe(200);
	});

	it("remembers a network the owner signed in from for at least 30 days", async () => {
		await requestCode(KNOWN);
		expect((await tryCode(KNOWN, OWNER_IP, lastCodeFor(KNOWN))).status).toBe(200);
		// Spend the unfamiliar budget 29 days later; the owner's network still has its own.
		vi.setSystemTime(new Date(Date.now() + 29 * 24 * 60 * 60 * 1000));
		for (let round = 0; round < EMAIL_STEP_LIMITS["new-code-address"]; round++) {
			vi.setSystemTime(new Date(Date.now() + 1000));
			const net = otherNetwork(800 + round);
			await requestCode(KNOWN, net);
			for (let g = 0; g < 3; g++) await tryCode(KNOWN, net);
		}
		vi.setSystemTime(new Date(Date.now() + 1000));
		expect((await requestCode(KNOWN)).status).toBe(200);
	});

	it("bounds what one network can ask for across addresses", async () => {
		const net = otherNetwork(7);
		for (let i = 0; i < perNetwork; i++) expect((await requestCode(`a${i}@example.com`, net)).status).toBe(200);
		expect((await requestCode("fresh@example.com", net)).status).toBe(429);
		expect((await requestCode("fresh@example.com", otherNetwork(8))).status).toBe(200);
	});

	it("answers a registered and an unregistered address the same, under and over the limit", async () => {
		for (let i = 0; i < perAddressNetwork; i++) {
			expect(await answer(await requestCode(UNKNOWN))).toEqual(await answer(await requestCode(KNOWN)));
		}
		const known = await answer(await requestCode(KNOWN));
		const unknown = await answer(await requestCode(UNKNOWN));

		expect(known.status).toBe(429);
		expect(unknown).toEqual(known);
	});

	it("admits the address again once the window has passed", async () => {
		for (let i = 0; i < perAddressNetwork; i++) await requestCode(KNOWN);
		expect((await requestCode(KNOWN)).status).toBe(429);

		vi.setSystemTime(new Date(Date.now() + EMAIL_STEP_WINDOW_MS));

		expect((await requestCode(KNOWN)).status).toBe(200);
	});

	it("applies no limit when the auth rate limit is switched off", async () => {
		h.limitsOn = false;
		for (let i = 0; i < perAddressNetwork * 2; i++) expect((await requestCode(KNOWN)).status).toBe(200);
	});

	it("serves only the sign-in code, answering every other type the same for any address", async () => {
		for (const type of ["email-verification", "forget-password"]) {
			const known = await answer(await requestCode(KNOWN, OWNER_IP, type));
			const unknown = await answer(await requestCode(UNKNOWN, OWNER_IP, type));

			expect(known.status).toBe(400);
			expect(unknown).toEqual(known);
		}
		expect(h.send).not.toHaveBeenCalled();
	});
});

describe("checking a sign-in code (the sign-in and step-up forms)", () => {
	const failedLimit = EMAIL_STEP_LIMITS["verify-failed-address-network"];

	it("signs the owner in with a correct code while others hammer the address with wrong ones", async () => {
		expect((await requestCode(KNOWN)).status).toBe(200);
		const code = lastCodeFor(KNOWN);

		for (let i = 0; i < failedLimit * 5; i++) {
			const res = await tryCode(KNOWN, otherNetwork(i % 25));
			expect(res.status).not.toBe(200);
		}

		expect((await tryCode(KNOWN, OWNER_IP, code)).status).toBe(200);
	});

	it("keeps the owner's code valid after another network asks for a code for the same address", async () => {
		expect((await requestCode(KNOWN)).status).toBe(200);
		const code = lastCodeFor(KNOWN);

		for (let i = 0; i < 4; i++) {
			// Better Auth reads the newest row; the clock is frozen here, so move it on.
			vi.setSystemTime(new Date(Date.now() + 1000));
			expect((await requestCode(KNOWN, otherNetwork(40 + i))).status).toBe(200);
		}

		expect((await tryCode(KNOWN, OWNER_IP, code)).status).toBe(200);
	});

	it("issues a fresh code once the old one is used up", async () => {
		await requestCode(KNOWN);
		const first = lastCodeFor(KNOWN);
		for (let i = 0; i < 3; i++) await tryCode(KNOWN);
		// Better Auth reads the newest row; the clock is frozen here, so move it on.
		vi.setSystemTime(new Date(Date.now() + 1000));
		await requestCode(KNOWN);
		const second = lastCodeFor(KNOWN);

		expect((await tryCode(KNOWN, OWNER_IP, second)).status).toBe(200);
		expect(second === first ? "same" : "fresh").toBe("fresh");
	});

	it("answers a check from a network that asked for no code exactly as a wrong code", async () => {
		await requestCode(KNOWN);
		const wrong = await answer(await tryCode(KNOWN, OWNER_IP));
		const elsewhere = await answer(await tryCode(KNOWN, otherNetwork(3)));

		expect(wrong.status).toBe(400);
		expect(elsewhere).toEqual(wrong);
	});

	it.each([
		["a number for the code", { email: KNOWN, otp: 123456 }],
		["no code", { email: KNOWN }],
		["an object for the code", { email: KNOWN, otp: { code: "000000" } }],
		["a list for the code", { email: KNOWN, otp: ["000000"] }],
	])("never marks a network as signed in from a malformed check (%s), and counts it as failed", async (_label, body) => {
		const attacker = otherNetwork(1400);
		await requestCode(KNOWN, attacker);
		for (let i = 0; i < EMAIL_STEP_LIMITS["verify-failed-address-network"]; i++) {
			const res = await auth.handler(
				new Request("https://app.test/api/auth/sign-in/email-otp", {
					method: "POST",
					headers: { "content-type": "application/json", origin: "https://app.test", "cf-connecting-ip": attacker },
					body: JSON.stringify(body),
				}),
			);
			expect(res.status).not.toBe(200);
		}
		// Every malformed check counted as a failure.
		expect((await tryCode(KNOWN, attacker)).status).toBe(429);

		// And the network is not "known": it draws from the shared budget, which others then spend.
		for (let round = 0; round < EMAIL_STEP_LIMITS["new-code-address"]; round++) {
			vi.setSystemTime(new Date(Date.now() + 1000));
			const net = otherNetwork(1500 + round);
			await requestCode(KNOWN, net);
			for (let g = 0; g < 3; g++) await tryCode(KNOWN, net);
		}
		vi.setSystemTime(new Date(Date.now() + 1000));
		// Were it "known", it would be served from the protected budget; it is refused instead.
		expect((await requestCode(KNOWN, attacker)).status).toBe(429);
	});

	it("does not count a correct code: failures below the limit, then the right code, signs in", async () => {
		await requestCode(KNOWN);
		const code = lastCodeFor(KNOWN);
		for (let i = 0; i < 2; i++) expect((await tryCode(KNOWN)).status).toBe(400);

		expect((await tryCode(KNOWN, OWNER_IP, code)).status).toBe(200);
	});

	it("counts a successful check toward nothing", async () => {
		await requestCode(KNOWN);
		for (let i = 0; i < failedLimit - 1; i++) expect((await tryCode(KNOWN)).status).not.toBe(429);
		await requestCode(KNOWN);
		expect((await tryCode(KNOWN, OWNER_IP, lastCodeFor(KNOWN))).status).toBe(200);

		// One failure is still left: the sign-in above was not counted as one.
		expect((await tryCode(KNOWN)).status).toBe(400);
		expect((await tryCode(KNOWN)).status).toBe(429);
	});

	it("refuses checks once one network has failed the limit for the address, the same for any address", async () => {
		await requestCode(KNOWN);
		await requestCode(UNKNOWN);
		for (let i = 0; i < failedLimit; i++) {
			expect((await tryCode(KNOWN)).status).not.toBe(429);
			expect((await tryCode(UNKNOWN)).status).not.toBe(429);
		}
		const known = await answer(await tryCode(KNOWN));
		const unknown = await answer(await tryCode(UNKNOWN));

		expect(known.status).toBe(429);
		expect(known.body).toMatchObject({ code: EMAIL_STEP_RATE_LIMITED });
		expect(unknown).toEqual(known);
	});

	it("admits checks again once the window has passed", async () => {
		await requestCode(KNOWN);
		for (let i = 0; i < failedLimit; i++) await tryCode(KNOWN);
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
		const res = await post(
			path,
			{ email: KNOWN, otp: "000000", type: "sign-in", newEmail: "n@example.com", password: "x".repeat(12) },
			OWNER_IP,
		);

		expect(res.status).toBe(404);
		expect(h.send).not.toHaveBeenCalled();
	});
});
